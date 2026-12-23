import { SUBAGENT_RESULT_SOURCE_PREFIX } from "../../agents/subagents/execution-store.js";
import { attachPromptImages } from "../../services/prompt-images.js";
import type { UserTextPartInput } from "../../skill/slash-expansion.js";
import { legacySlashBody, slashSkillUsage } from "../../skill/usage.js";
import { RuntimeInputSnapshotChangedError } from "../../core/lifecycle/runtime-input-error.js";
/* eslint-disable @typescript-eslint/require-await -- Synchronous domain transitions implement an async persistence contract. */
import { isDeepStrictEqual } from "node:util";
import {
  getDatabase,
  runWriteTransaction,
  type DatabaseConnection,
} from "../../services/database/index.js";
import type {
  Message,
  MessageManager,
  MessageWithParts,
  Part,
  RuntimeInputOrigin,
} from "../../core/message/types.js";
import { nextHistoryCreatedAt } from "../../core/message/database-store.js";
import { applyMessagePatch } from "../../core/message/message-patch.js";
import type { AgentStepRequestRecord } from "../../core/message/types.js";
import type { RunLedger, RunLedgerRecord } from "../run-ledger/types.js";
import type { PromptSubmissionRecord } from "./types.js";
import { InMemoryPromptSubmissionStore } from "./in-memory-store.js";
import {
  assertSessionWriter,
  promptSubmissionRowToRecord,
  type PromptSubmissionRow,
} from "./database-store.js";

export class SteerPromptChangedError extends Error {}
export interface SteerQueuedPromptInput {
  readonly expectedContent?: Pick<
    PromptSubmissionRecord,
    "text" | "namingSource"
  >;
  readonly parts?: readonly UserTextPartInput[];
  readonly promptId: string;
  readonly expectedRunId: string;
  readonly clientRequestId: string;
  readonly scopeKey: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly agent?: string;
}
export interface SteerQueuedPromptReceipt {
  readonly promptId: string;
  readonly userMessageId: string;
  readonly inputId: string;
  readonly acceptedTargetRunId: string;
  readonly acceptedAt: number;
  readonly clientRequestId: string;
}
export interface CurrentRunInputRecord {
  readonly inputId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly source: RuntimeInputOrigin["kind"];
  readonly sourceId: string;
  readonly messageId: string;
  readonly acceptedAt: number;
  readonly firstAttemptRequestId?: string;
  readonly firstAttemptAt?: number;
  readonly processedRequestId?: string;
  readonly processedAt?: number;
  readonly closedAt?: number;
  readonly closeReason?: string;
  readonly observation?: {
    readonly waitGeneration: number;
    readonly reason: "deadline" | "approval-change";
    readonly approvalFingerprint?: string;
    readonly observedAt: number;
  };
}
export interface AcceptRuntimeInput {
  readonly inputId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly source: RuntimeInputOrigin["kind"];
  readonly sourceId: string;
  readonly message: MessageWithParts;
  readonly observation?: CurrentRunInputRecord["observation"];
}
export interface SteerQueuedPromptResult {
  readonly status: "steered";
  readonly receipt: SteerQueuedPromptReceipt;
  readonly prompt: PromptSubmissionRecord;
  readonly message: MessageWithParts;
}
export type SteerQueuedPromptOutcome =
  | SteerQueuedPromptResult
  | {
      readonly status: "not-steered";
      readonly reason:
        | "target-unavailable"
        | "target-sealed"
        | "prompt-not-queued";
      readonly prompt: PromptSubmissionRecord;
    };
export interface CurrentRunInputStore {
  /** Synchronous fact query for admission within the session owner boundary. */
  isAcceptingSteer(runId: string): boolean;
  /** Durable session candidates, including pending inputs; callers project closure. */
  listUnconsumedSteers(
    sessionId: string,
  ): Promise<readonly CurrentRunInputRecord[]>;
  setStateChangeObserver(observer: (sessionId: string) => void): void;
  sealSteer(runId: string): Promise<void>;
  acceptRuntimeInput(input: AcceptRuntimeInput): Promise<CurrentRunInputRecord>;
  steerQueued(input: SteerQueuedPromptInput): Promise<SteerQueuedPromptOutcome>;
  getInputForProjection(inputId: string): CurrentRunInputRecord | undefined;
  getInput(inputId: string): Promise<CurrentRunInputRecord | undefined>;
  /** Saved input facts, including processed and closed records; never reopens a run. */
  listByRun(runId: string): Promise<readonly CurrentRunInputRecord[]>;
  listBySource(
    sessionId: string,
    sourceId: string,
  ): Promise<readonly CurrentRunInputRecord[]>;
  listPending(runId: string): Promise<readonly CurrentRunInputRecord[]>;
  getMessages(runId: string): Promise<readonly MessageWithParts[]>;
  filterModelHistory(
    messages: readonly MessageWithParts[],
  ): Promise<readonly MessageWithParts[]>;
  admitRequestAttempt(
    request: AgentStepRequestRecord,
    signal?: AbortSignal,
  ): Promise<void>;
  confirmRequestSuccess(requestId: string): Promise<readonly string[]>;
  /** Repair a missing acknowledgement using exact persisted successful request membership. */
  reconcileRequestSuccess(
    inputId: string,
  ): Promise<CurrentRunInputRecord | undefined>;
  close(runId: string, reason: string): Promise<void>;
  tryCloseForCompletion(runId: string): Promise<boolean>;
  dismissObservations(runId: string, reason: string): Promise<void>;
  setRequestCommitObserver(
    observer: (messages: readonly MessageWithParts[]) => void,
  ): void;
  setMessageCommitObserver(observer: (message: MessageWithParts) => void): void;
  subscribe(runId: string, wake: () => void): () => void;
}
export class CurrentRunInputConflictError extends Error {
  readonly code = "CURRENT_RUN_INPUT_CONFLICT";
  constructor(
    message: string,
    readonly reason?: "target-closed" | "source-rewound",
  ) {
    super(message);
    this.name = "CurrentRunInputConflictError";
  }
}
function conflict(message: string): never {
  throw new CurrentRunInputConflictError(message);
}
function required(value: string): void {
  if (!value.trim()) conflict("Input identity must not be empty");
}
function pending(record: CurrentRunInputRecord): boolean {
  return (
    record.closedAt === undefined && record.processedRequestId === undefined
  );
}
abstract class CurrentInputs implements CurrentRunInputStore {
  protected readonly locallyClosed = new Set<string>();
  private stateChangeObserver: ((sessionId: string) => void) | undefined;
  setStateChangeObserver(observer: (sessionId: string) => void): void {
    this.stateChangeObserver = observer;
  }
  private notifyStateChanged(runId: string): void {
    const sessionId = this.run(runId)?.sessionId;
    if (sessionId === undefined) return;
    try {
      this.stateChangeObserver?.(sessionId);
    } catch {
      /* Durable input facts cannot be rolled back by a projection observer. */
    }
  }
  private notifyMessage(message: MessageWithParts): void {
    try {
      this.messageObserver?.(message);
    } catch {
      /* Durable acceptance remains successful even when the view cannot update. */
    }
  }
  private requestObserver?: (messages: readonly MessageWithParts[]) => void;
  setRequestCommitObserver(
    observer: (messages: readonly MessageWithParts[]) => void,
  ): void {
    this.requestObserver = observer;
  }
  private messageObserver: ((message: MessageWithParts) => void) | undefined;
  setMessageCommitObserver(
    observer: (message: MessageWithParts) => void,
  ): void {
    this.messageObserver = observer;
  }
  private readonly listeners = new Map<string, Set<() => void>>();
  constructor(protected readonly now: () => number = Date.now) {}
  protected abstract transaction<T>(operation: () => T): Promise<T>;
  protected abstract run(runId: string): RunLedgerRecord | undefined;
  protected abstract closeRun(runId: string, reason: string, at: number): void;
  protected abstract sealSteerRun(runId: string, at: number): void;
  protected isRewoundResult?(input: AcceptRuntimeInput): boolean;
  protected abstract readInput(id: string): CurrentRunInputRecord | undefined;
  protected abstract inputs(runId: string): readonly CurrentRunInputRecord[];
  protected abstract sessionInputs(
    sessionId: string,
  ): readonly CurrentRunInputRecord[];
  protected abstract saveInput(record: CurrentRunInputRecord): void;
  protected abstract readMessage(id: string): MessageWithParts | undefined;
  protected abstract nextCreatedAt(message: Message, now: number): number;
  protected abstract updateAdmittedMessage(message: Message): void;
  protected abstract putMessage(message: MessageWithParts): void;
  protected abstract prompt(id: string): PromptSubmissionRecord | undefined;
  protected abstract promptBySteerRequest(
    scope: string,
    request: string,
  ): PromptSubmissionRecord | undefined;
  protected abstract putPrompt(prompt: PromptSubmissionRecord): void;
  protected abstract requestMessage(
    requestId: string,
  ): MessageWithParts | undefined;
  protected abstract indexRequest(requestId: string, messageId: string): void;
  protected abstract findSuccessfulRequest(
    input: CurrentRunInputRecord,
  ): string | undefined;
  protected effectiveInput(
    record: CurrentRunInputRecord,
  ): CurrentRunInputRecord {
    const run = this.run(record.runId);
    return record.closedAt === undefined && run?.inputsClosedAt !== undefined
      ? {
          ...record,
          closedAt: run.inputsClosedAt,
          closeReason: run.inputsCloseReason ?? run.status,
        }
      : record;
  }
  isAcceptingSteer(runId: string): boolean {
    const run = this.run(runId);
    return (
      run?.status === "running" &&
      run.inputsClosedAt === undefined &&
      run.steerClosedAt === undefined &&
      !this.locallyClosed.has(runId)
    );
  }

  private active(
    runId: string,
    sessionId?: string,
    scope?: string,
  ): RunLedgerRecord {
    const run = this.run(runId);
    if (
      run?.inputsClosedAt !== undefined ||
      this.locallyClosed.has(runId) ||
      (run !== undefined &&
        run.status !== "pending" &&
        run.status !== "running")
    )
      throw new CurrentRunInputConflictError(
        "Target run is closed or not active",
        "target-closed",
      );
    if (run?.status !== "running")
      conflict("Target run is closed or not active");
    if (
      sessionId !== undefined &&
      (run.sessionId !== sessionId || run.contextScopeId !== scope)
    )
      conflict("Target run scope conflict");
    return run;
  }
  private prepareMessage(input: AcceptRuntimeInput): MessageWithParts {
    const message = structuredClone(input.message);
    if (
      message.info.id.trim() === "" ||
      message.info.role !== "user" ||
      message.info.sessionId !== input.sessionId ||
      message.info.contextScopeId !== input.contextScopeId
    )
      conflict("Input message scope conflict");
    const text = message.parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    if (
      (!text.trim() &&
        !message.parts.some((p) => p.type === "text" && p.media?.length)) ||
      message.parts.some(
        (p) =>
          p.messageId !== message.info.id ||
          p.sessionId !== input.sessionId ||
          p.contextScopeId !== input.contextScopeId ||
          p.type !== "text" ||
          p.time?.compacted !== undefined,
      )
    )
      conflict("Input requires complete un-compacted text parts");
    const expected: RuntimeInputOrigin = {
      kind: input.source,
      inputId: input.inputId,
      targetRunId: input.runId,
      sourceId: input.sourceId,
    };
    if (
      message.info.runtimeInput &&
      !isDeepStrictEqual(message.info.runtimeInput, expected)
    )
      conflict("Input provenance conflict");
    return {
      ...message,
      info: { ...message.info, runId: input.runId, runtimeInput: expected },
    };
  }
  private nextAcceptedAt(runId: string): number {
    // All input sources share one durable run order, even within a millisecond.
    // A queued prompt's earlier admission time cannot order a later manual steer.
    return this.inputs(runId).reduce(
      (at, input) => Math.max(at, input.acceptedAt + 1),
      this.now(),
    );
  }
  private acceptSync(
    input: AcceptRuntimeInput,
    acceptedAt = this.nextAcceptedAt(input.runId),
  ): CurrentRunInputRecord {
    for (const id of [
      input.inputId,
      input.runId,
      input.sessionId,
      input.sourceId,
    ])
      required(id);
    let message = this.prepareMessage(input);
    const old = this.readInput(input.inputId);
    if (old) {
      if (
        old.runId !== input.runId ||
        old.sessionId !== input.sessionId ||
        old.contextScopeId !== input.contextScopeId ||
        old.source !== input.source ||
        old.sourceId !== input.sourceId ||
        old.messageId !== message.info.id
      )
        conflict("Input idempotency conflict");
      const saved = this.readMessage(old.messageId);
      if (!saved || !isDeepStrictEqual(saved.parts, message.parts))
        conflict("Input content conflict");
      return old;
    }
    this.active(input.runId, input.sessionId, input.contextScopeId);
    if (
      this.inputs(input.runId).some(
        (r) => r.source === input.source && r.sourceId === input.sourceId,
      )
    )
      conflict("Input source conflict");
    const existing = this.readMessage(message.info.id);
    if (existing) {
      if (
        existing.info.sessionId !== input.sessionId ||
        existing.info.contextScopeId !== input.contextScopeId ||
        existing.info.role !== "user" ||
        (existing.info.runtimeInput &&
          !isDeepStrictEqual(
            existing.info.runtimeInput,
            message.info.runtimeInput,
          )) ||
        existing.parts
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("") !==
          message.parts
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("")
      )
        conflict("Existing message identity/content conflict");
      // An already persisted reserved ID keeps its original text part identities.
      message = { ...message, parts: existing.parts };
    }
    const record: CurrentRunInputRecord = {
      inputId: input.inputId,
      runId: input.runId,
      sessionId: input.sessionId,
      contextScopeId: input.contextScopeId,
      source: input.source,
      sourceId: input.sourceId,
      messageId: message.info.id,
      acceptedAt,
      ...(input.observation ? { observation: input.observation } : {}),
    };
    this.putMessage(message);
    this.saveInput(record);
    return record;
  }
  async acceptRuntimeInput(
    input: AcceptRuntimeInput,
  ): Promise<CurrentRunInputRecord> {
    const { result, created } = await this.transaction(() => {
      if (input.source === "subagent-result" && this.isRewoundResult?.(input))
        throw new CurrentRunInputConflictError(
          "Subagent result was rewound",
          "source-rewound",
        );
      const created = !this.readInput(input.inputId);
      return { result: this.acceptSync(input), created };
    });
    this.notifyMessage(this.readMessage(result.messageId) ?? input.message);
    if (created) this.wake(input.runId);
    return result;
  }
  async steerQueued(
    input: SteerQueuedPromptInput,
  ): Promise<SteerQueuedPromptOutcome> {
    required(input.clientRequestId);
    const result = await this.transaction<SteerQueuedPromptOutcome>(() => {
      const previous = this.promptBySteerRequest(
        input.scopeKey,
        input.clientRequestId,
      );
      if (previous) {
        const receipt = previous.steerReceipt;
        if (
          !receipt ||
          previous.promptId !== input.promptId ||
          previous.sessionId !== input.sessionId ||
          receipt.acceptedTargetRunId !== input.expectedRunId
        )
          conflict("Steer idempotency conflict");
        const message = this.readMessage(previous.userMessageId);
        if (!message || message.info.contextScopeId !== input.contextScopeId)
          conflict("Steer message conflict");
        return { status: "steered", receipt, prompt: previous, message };
      }
      const prompt = this.prompt(input.promptId);
      if (
        prompt?.scopeKey !== input.scopeKey ||
        prompt.sessionId !== input.sessionId
      )
        conflict("Queued prompt scope or status conflict");
      if (prompt.status !== "queued")
        return { status: "not-steered", reason: "prompt-not-queued", prompt };
      if ((prompt.editLeaseExpiresAt ?? 0) > this.now())
        conflict("Queued prompt edit lease is active");
      const target = this.run(input.expectedRunId);
      if (
        target &&
        (target.sessionId !== input.sessionId ||
          target.contextScopeId !== input.contextScopeId)
      )
        conflict("Target run scope conflict");
      if (
        target?.status !== "running" ||
        target.inputsClosedAt !== undefined ||
        this.locallyClosed.has(input.expectedRunId)
      )
        return { status: "not-steered", reason: "target-unavailable", prompt };
      if (target.steerClosedAt !== undefined)
        return { status: "not-steered", reason: "target-sealed", prompt };
      if (
        input.expectedContent &&
        (input.parts || slashSkillUsage(prompt.namingSource)) &&
        (input.expectedContent.text !== prompt.text ||
          !isDeepStrictEqual(
            input.expectedContent.namingSource,
            prompt.namingSource,
          ))
      )
        throw new SteerPromptChangedError();
      const inputId = `steer:${prompt.promptId}`;
      const acceptedAt = this.nextAcceptedAt(input.expectedRunId);
      const expanded = input.parts ?? [
        {
          type: "text" as const,
          text: prompt.text,
          ...(legacySlashBody(prompt) && {
            metadata: { skillUsage: slashSkillUsage(prompt.namingSource) },
          }),
        },
      ];
      const parts =
        attachPromptImages(prompt.text, expanded, prompt.images) ?? expanded;
      const message: MessageWithParts = {
        info: {
          id: prompt.userMessageId,
          sessionId: prompt.sessionId,
          contextScopeId: input.contextScopeId,
          role: "user",
          agent: input.agent ?? "default",
          time: { created: acceptedAt, updated: acceptedAt },
        },
        parts: parts.map((part, i) => ({
          ...part,
          id: `${prompt.userMessageId}:steer-text${i ? `-${String(i)}` : ""}`,
          messageId: prompt.userMessageId,
          sessionId: prompt.sessionId,
          contextScopeId: input.contextScopeId,
          orderIndex: i,
        })),
      };
      const accepted = this.acceptSync(
        {
          inputId,
          runId: input.expectedRunId,
          sessionId: input.sessionId,
          contextScopeId: input.contextScopeId,
          source: "user-steer",
          sourceId: prompt.promptId,
          message,
        },
        acceptedAt,
      );
      const receipt: SteerQueuedPromptReceipt = {
        promptId: prompt.promptId,
        userMessageId: prompt.userMessageId,
        inputId,
        acceptedTargetRunId: input.expectedRunId,
        acceptedAt: accepted.acceptedAt,
        clientRequestId: input.clientRequestId,
      };
      const converted: PromptSubmissionRecord = {
        ...prompt,
        status: "steered",
        steerReceipt: receipt,
        editLeaseId: undefined,
        editLeaseOwnerId: undefined,
        editLeaseExpiresAt: undefined,
        updatedAt: accepted.acceptedAt,
        endedAt: accepted.acceptedAt,
      };
      this.putPrompt(converted);
      return {
        status: "steered",
        receipt,
        prompt: converted,
        message: this.readMessage(prompt.userMessageId) ?? message,
      };
    });
    if (result.status === "steered") {
      this.notifyMessage(result.message);
      this.wake(input.expectedRunId);
    }
    return result;
  }
  getInputForProjection(inputId: string): CurrentRunInputRecord | undefined {
    const record = this.readInput(inputId);
    if (!record || record.closedAt !== undefined) return record;
    const run = this.run(record.runId);
    if (!run || run.status === "pending" || run.status === "running")
      return record;
    return {
      ...record,
      closedAt: run.endedAt ?? run.createdAt,
      closeReason: run.status,
    };
  }
  async getInput(inputId: string): Promise<CurrentRunInputRecord | undefined> {
    return this.readInput(inputId);
  }
  async listByRun(runId: string): Promise<readonly CurrentRunInputRecord[]> {
    return this.inputs(runId);
  }
  async listBySource(
    sessionId: string,
    sourceId: string,
  ): Promise<readonly CurrentRunInputRecord[]> {
    return this.sessionInputs(sessionId).filter(
      (input) => input.sourceId === sourceId,
    );
  }
  async listUnconsumedSteers(
    sessionId: string,
  ): Promise<readonly CurrentRunInputRecord[]> {
    return this.sessionInputs(sessionId).filter(
      (record) =>
        record.source === "user-steer" &&
        record.processedRequestId === undefined,
    );
  }
  async listPending(runId: string): Promise<readonly CurrentRunInputRecord[]> {
    return this.inputs(runId).filter(pending);
  }
  async getMessages(runId: string): Promise<readonly MessageWithParts[]> {
    return this.inputs(runId)
      .filter(pending)
      .map((r) => {
        const m = this.readMessage(r.messageId);
        if (!m) throw new Error("Persisted input message missing");
        return m;
      });
  }
  async filterModelHistory(
    messages: readonly MessageWithParts[],
  ): Promise<readonly MessageWithParts[]> {
    return messages.filter((m) => {
      const origin = m.info.runtimeInput;
      if (!origin) return true;
      const input = this.readInput(origin.inputId);
      if (input?.messageId !== m.info.id || input.runId !== origin.targetRunId)
        return false;
      return (
        input.processedRequestId !== undefined ||
        (input.source !== "background-task-result" &&
          input.source !== "subagent-result" &&
          input.source !== "subagent-message" &&
          input.closedAt !== undefined &&
          input.firstAttemptRequestId !== undefined)
      );
    });
  }
  async admitRequestAttempt(
    request: AgentStepRequestRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    const messages = await this.transaction(() => {
      signal?.throwIfAborted();
      this.active(request.runId);
      const owner = this.readMessage(request.messageId);
      if (
        owner?.info.role !== "assistant" ||
        owner.info.runId !== request.runId
      )
        conflict("Request message owner conflict");
      const ids = [...(request.inputIds ?? [])];
      if (new Set(ids).size !== ids.length)
        conflict("Duplicate request input membership");
      const records = ids.map((id) => {
        const r = this.readInput(id);
        if (r?.runId !== request.runId || r.closedAt !== undefined)
          conflict("Request input is closed or belongs to another run");
        return r;
      });
      // A prepared wait observation cannot race ahead of newly accepted business input.
      if (
        records.some(
          (record) =>
            record.source === "subagent-status" &&
            record.firstAttemptRequestId === undefined,
        ) &&
        this.inputs(request.runId).some(
          (record) =>
            pending(record) &&
            record.source !== "subagent-status" &&
            !ids.includes(record.inputId),
        )
      ) {
        throw new RuntimeInputSnapshotChangedError();
      }
      const existingOwner = this.requestMessage(request.requestId);
      if (existingOwner && existingOwner.info.id !== owner.info.id)
        conflict("Request identity owner conflict");
      const previous = owner.info.modelRequests?.find(
        (r) => r.requestId === request.requestId,
      );
      if (previous && !isDeepStrictEqual(previous.inputIds ?? [], ids))
        conflict("Immutable request membership conflict");
      const at = this.now();
      const firstInputs = records
        .filter((record) => record.firstAttemptRequestId === undefined)
        .sort(
          (left, right) =>
            left.acceptedAt - right.acceptedAt ||
            left.inputId.localeCompare(right.inputId),
        );
      let next = firstInputs.length
        ? this.nextCreatedAt(owner.info, at)
        : owner.info.time.created;
      const positioned = firstInputs.map((record) => {
        const message = this.readMessage(record.messageId);
        if (!message) throw new Error("Persisted input message missing");
        return {
          ...message,
          info: {
            ...message.info,
            time: { ...message.info.time, created: next++ },
          },
        };
      });
      const reply = {
        ...owner,
        info: applyMessagePatch(owner.info, {
          time: { created: next },
          modelRequests: [{ ...request, inputIds: ids }],
        }),
      };
      this.indexRequest(request.requestId, owner.info.id);
      for (const message of positioned)
        this.updateAdmittedMessage(message.info);
      this.updateAdmittedMessage(reply.info);
      for (const record of firstInputs)
        this.saveInput({
          ...record,
          firstAttemptRequestId: request.requestId,
          firstAttemptAt: at,
        });
      return [...positioned, reply];
    });
    try {
      this.requestObserver?.(messages);
    } catch {
      /* A failed projection cannot invalidate a committed model request. */
    }
  }
  async reconcileRequestSuccess(
    inputId: string,
  ): Promise<CurrentRunInputRecord | undefined> {
    const input = this.readInput(inputId);
    if (!input || input.processedRequestId || !input.firstAttemptRequestId)
      return input;
    const requestId = this.findSuccessfulRequest(input);
    if (requestId) await this.confirmRequestSuccess(requestId);
    return this.readInput(inputId);
  }
  async confirmRequestSuccess(requestId: string): Promise<readonly string[]> {
    const result = await this.transaction(() => {
      const owner = this.requestMessage(requestId);
      if (owner?.info.role !== "assistant")
        conflict("Request attempt not found");
      const request = owner.info.modelRequests?.find(
        (r) => r.requestId === requestId,
      );
      if (request?.purpose !== "agent-step")
        conflict("Request attempt not found");
      if (request.outcome !== "success")
        conflict("Only a persisted successful request can confirm processing");
      const records = (request.inputIds ?? []).map((id) => {
        const r = this.readInput(id);
        if (r?.runId !== request.runId || !r.firstAttemptRequestId)
          conflict("Request input owner conflict");
        return r;
      });
      const at = this.now();
      const processed: string[] = [];
      for (const r of records)
        if (!r.processedRequestId) {
          this.saveInput({
            ...r,
            processedRequestId: requestId,
            processedAt: at,
          });
          processed.push(r.inputId);
        }
      return { runId: request.runId, processed };
    });
    this.wake(result.runId);
    this.notifyStateChanged(result.runId);
    return result.processed;
  }
  close(runId: string, reason: string): Promise<void> {
    this.locallyClosed.add(runId);
    return this.transaction(() => {
      const at = this.now();
      this.closeRun(runId, reason, at);
      for (const r of this.inputs(runId))
        if (r.closedAt === undefined)
          this.saveInput({ ...r, closedAt: at, closeReason: reason });
    }).then(() => {
      this.wake(runId);
      this.notifyStateChanged(runId);
    });
  }
  async sealSteer(runId: string): Promise<void> {
    await this.transaction(() => {
      this.active(runId);
      this.sealSteerRun(runId, this.now());
    });
  }
  async tryCloseForCompletion(runId: string): Promise<boolean> {
    return this.transaction(() => {
      if (
        this.locallyClosed.has(runId) ||
        this.run(runId)?.inputsClosedAt !== undefined
      )
        return true;
      this.active(runId);
      if (this.inputs(runId).some(pending)) return false;
      this.closeRun(runId, "completed", this.now());
      this.locallyClosed.add(runId);
      return true;
    });
  }
  async dismissObservations(runId: string, reason: string): Promise<void> {
    const changed = await this.transaction(() => {
      let changed = false;
      for (const r of this.inputs(runId))
        if (
          r.source === "subagent-status" &&
          r.firstAttemptRequestId === undefined &&
          r.closedAt === undefined
        ) {
          this.saveInput({ ...r, closedAt: this.now(), closeReason: reason });
          changed = true;
        }
      return changed;
    });
    if (changed) this.wake(runId);
  }
  subscribe(runId: string, wake: () => void): () => void {
    const entries = this.listeners.get(runId) ?? new Set();
    entries.add(wake);
    this.listeners.set(runId, entries);
    return () => {
      entries.delete(wake);
      if (entries.size === 0) this.listeners.delete(runId);
    };
  }
  private wake(runId: string): void {
    for (const wake of this.listeners.get(runId) ?? [])
      try {
        wake();
      } catch {
        /* Durable input is authoritative; observers cannot roll back acceptance. */
      }
  }
}

export class InMemoryCurrentRunInputStore extends CurrentInputs {
  private readonly messages: NonNullable<MessageManager["runtimeInputMemory"]>;
  private readonly records = new Map<string, CurrentRunInputRecord>();
  private readonly requestOwners = new Map<string, string>();
  constructor(
    private readonly options: {
      runLedger: RunLedger;
      promptStore: InMemoryPromptSubmissionStore;
      messageManager: MessageManager;
      now?: () => number;
    },
  ) {
    super(options.now);
    if (
      !options.runLedger.runtimeInputMemory ||
      !options.messageManager.runtimeInputMemory
    )
      throw new Error(
        "Current-run input memory store requires shared ledger/message memory state",
      );
    this.messages = options.messageManager.runtimeInputMemory;
  }
  protected async transaction<T>(operation: () => T): Promise<T> {
    return operation();
  }
  protected run(id: string): RunLedgerRecord | undefined {
    return this.options.runLedger.runtimeInputMemory?.get(id);
  }
  protected closeRun(id: string, reason: string, at: number): void {
    this.options.runLedger.runtimeInputMemory?.close(id, reason, at);
  }
  protected sealSteerRun(id: string, at: number): void {
    this.options.runLedger.runtimeInputMemory?.sealSteer(id, at);
  }
  protected readInput(id: string): CurrentRunInputRecord | undefined {
    const r = this.records.get(id);
    return r ? this.effectiveInput(structuredClone(r)) : undefined;
  }
  protected inputs(run: string): readonly CurrentRunInputRecord[] {
    return [...this.records.values()]
      .filter((r) => r.runId === run)
      .sort(
        (a, b) =>
          a.acceptedAt - b.acceptedAt || a.inputId.localeCompare(b.inputId),
      )
      .map((r) => this.effectiveInput(structuredClone(r)));
  }
  protected sessionInputs(sessionId: string): readonly CurrentRunInputRecord[] {
    return [...this.records.values()]
      .filter((record) => record.sessionId === sessionId)
      .sort(
        (left, right) =>
          left.acceptedAt - right.acceptedAt ||
          left.inputId.localeCompare(right.inputId),
      )
      .map((record) => this.effectiveInput(structuredClone(record)));
  }
  protected saveInput(r: CurrentRunInputRecord): void {
    this.records.set(r.inputId, structuredClone(r));
  }
  protected readMessage(id: string): MessageWithParts | undefined {
    return this.messages.get(id);
  }
  protected nextCreatedAt(message: Message, now: number): number {
    return this.messages.nextCreatedAt(
      message.sessionId,
      message.contextScopeId,
      now,
    );
  }
  protected updateAdmittedMessage(message: Message): void {
    this.messages.updateInfo(message);
  }
  protected putMessage(m: MessageWithParts): void {
    this.messages.put(m);
    if (m.info.role === "assistant")
      for (const r of m.info.modelRequests ?? [])
        this.requestOwners.set(r.requestId, m.info.id);
  }
  protected prompt(id: string): PromptSubmissionRecord | undefined {
    return this.options.promptStore.runtimeInputMemory.get(id);
  }
  protected promptBySteerRequest(
    scope: string,
    request: string,
  ): PromptSubmissionRecord | undefined {
    return this.options.promptStore.runtimeInputMemory
      .all()
      .find(
        (p) =>
          p.scopeKey === scope && p.steerReceipt?.clientRequestId === request,
      );
  }
  protected putPrompt(prompt: PromptSubmissionRecord): void {
    this.options.promptStore.runtimeInputMemory.put(prompt);
  }
  protected requestMessage(id: string): MessageWithParts | undefined {
    const owner = this.requestOwners.get(id);
    return owner ? this.readMessage(owner) : undefined;
  }
  protected indexRequest(id: string, messageId: string): void {
    this.requestOwners.set(id, messageId);
  }
  protected findSuccessfulRequest(
    input: CurrentRunInputRecord,
  ): string | undefined {
    for (const messageId of new Set(this.requestOwners.values())) {
      const message = this.readMessage(messageId)?.info;
      if (
        message?.role !== "assistant" ||
        message.sessionId !== input.sessionId ||
        message.contextScopeId !== input.contextScopeId
      )
        continue;
      const request = message.modelRequests?.find(
        (request) =>
          request.purpose === "agent-step" &&
          request.runId === input.runId &&
          request.outcome === "success" &&
          request.inputIds?.includes(input.inputId),
      );
      if (request) return request.requestId;
    }
    return undefined;
  }
}

export class DatabaseCurrentRunInputStore extends CurrentInputs {
  private readonly db: DatabaseConnection;
  constructor(options: { db?: DatabaseConnection; now?: () => number } = {}) {
    super(options.now);
    this.db = options.db ?? getDatabase();
  }
  /** Check inside the input/message write transaction: preparing result text can overlap rewind. */
  protected override isRewoundResult(input: AcceptRuntimeInput): boolean {
    if (!input.sourceId.startsWith(SUBAGENT_RESULT_SOURCE_PREFIX)) return false;
    return !!this.db
      .prepare(
        "SELECT 1 FROM subagent_execution WHERE execution_id = ? AND root_session_id = ? AND rewound_at IS NOT NULL",
      )
      .get(
        input.sourceId.slice(SUBAGENT_RESULT_SOURCE_PREFIX.length),
        input.sessionId,
      );
  }
  protected transaction<T>(operation: () => T): Promise<T> {
    return runWriteTransaction(this.db, operation);
  }
  protected run(id: string): RunLedgerRecord | undefined {
    const r = this.db
      .prepare<{
        run_id: string;
        session_id: string;
        context_scope_id: string | null;
        status: RunLedgerRecord["status"];
        trigger: RunLedgerRecord["triggerSource"];
        created_at: number;
        ended_at: number | null;
        inputs_closed_at: number | null;
        steer_closed_at: number | null;
        inputs_close_reason: string | null;
      }>("SELECT * FROM run_ledger WHERE run_id=?")
      .get(id);
    return r
      ? {
          runId: r.run_id,
          sessionId: r.session_id,
          contextScopeId: r.context_scope_id ?? undefined,
          status: r.status,
          triggerSource: r.trigger,
          createdAt: r.created_at,
          endedAt: r.ended_at ?? undefined,
          inputsClosedAt: r.inputs_closed_at ?? undefined,
          steerClosedAt: r.steer_closed_at ?? undefined,
          inputsCloseReason: r.inputs_close_reason ?? undefined,
        }
      : undefined;
  }
  protected closeRun(id: string, reason: string, at: number): void {
    this.db
      .prepare(
        "UPDATE run_ledger SET inputs_closed_at=COALESCE(inputs_closed_at,?),inputs_close_reason=COALESCE(inputs_close_reason,?) WHERE run_id=?",
      )
      .run(at, reason, id);
  }
  protected sealSteerRun(id: string, at: number): void {
    this.db
      .prepare(
        "UPDATE run_ledger SET steer_closed_at=COALESCE(steer_closed_at,?) WHERE run_id=?",
      )
      .run(at, id);
  }
  protected readInput(id: string): CurrentRunInputRecord | undefined {
    const r = this.db
      .prepare<{
        data: string;
      }>("SELECT data FROM current_run_input WHERE input_id=?")
      .get(id);
    return r
      ? this.effectiveInput(JSON.parse(r.data) as CurrentRunInputRecord)
      : undefined;
  }
  protected inputs(run: string): readonly CurrentRunInputRecord[] {
    return this.db
      .prepare<{ data: string }>(
        "SELECT data FROM current_run_input WHERE run_id=? ORDER BY accepted_at,input_id",
      )
      .all(run)
      .map((r) =>
        this.effectiveInput(JSON.parse(r.data) as CurrentRunInputRecord),
      );
  }
  protected sessionInputs(sessionId: string): readonly CurrentRunInputRecord[] {
    return this.db
      .prepare<{ data: string }>(
        "SELECT data FROM current_run_input WHERE session_id=? ORDER BY accepted_at,input_id",
      )
      .all(sessionId)
      .map((row) =>
        this.effectiveInput(JSON.parse(row.data) as CurrentRunInputRecord),
      );
  }
  override async listBySource(
    sessionId: string,
    sourceId: string,
  ): Promise<readonly CurrentRunInputRecord[]> {
    return this.db
      .prepare<{ data: string }>(
        "SELECT data FROM current_run_input WHERE session_id=? AND source_id=? ORDER BY accepted_at,input_id",
      )
      .all(sessionId, sourceId)
      .map((row) =>
        this.effectiveInput(JSON.parse(row.data) as CurrentRunInputRecord),
      );
  }
  protected saveInput(r: CurrentRunInputRecord): void {
    this.db
      .prepare(
        "INSERT INTO current_run_input(input_id,run_id,session_id,source,source_id,message_id,accepted_at,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(input_id) DO UPDATE SET data=excluded.data",
      )
      .run(
        r.inputId,
        r.runId,
        r.sessionId,
        r.source,
        r.sourceId,
        r.messageId,
        r.acceptedAt,
        JSON.stringify(r),
      );
  }
  protected readMessage(id: string): MessageWithParts | undefined {
    const r = this.db
      .prepare<{ data: string }>("SELECT data FROM message WHERE id=?")
      .get(id);
    if (!r) return undefined;
    return {
      info: JSON.parse(r.data) as Message,
      parts: this.db
        .prepare<{ data: string }>(
          "SELECT data FROM part WHERE message_id=? ORDER BY order_index",
        )
        .all(id)
        .map((p) => JSON.parse(p.data) as Part),
    };
  }
  protected nextCreatedAt(message: Message, now: number): number {
    return nextHistoryCreatedAt(
      this.db,
      message.sessionId,
      message.contextScopeId,
      now,
    );
  }
  protected updateAdmittedMessage(message: Message): void {
    this.db
      .prepare("UPDATE message SET created_at=?, data=? WHERE id=?")
      .run(message.time.created, JSON.stringify(message), message.id);
  }
  protected putMessage(m: MessageWithParts): void {
    const info = m.info;
    this.db
      .prepare(
        "INSERT INTO message(id,session_id,context_scope_id,role,agent,created_at,updated_at,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at",
      )
      .run(
        info.id,
        info.sessionId,
        info.contextScopeId ?? null,
        info.role,
        "agent" in info ? (info.agent ?? null) : null,
        info.time.created,
        info.time.updated ?? info.time.created,
        JSON.stringify(info),
      );
    for (const part of m.parts) {
      const old = this.db
        .prepare<{
          message_id: string;
        }>("SELECT message_id FROM part WHERE id=?")
        .get(part.id);
      if (old && old.message_id !== info.id)
        conflict("Input text part identity conflict");
      this.db
        .prepare(
          "INSERT INTO part(id,message_id,session_id,type,order_index,created_at,updated_at,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        )
        .run(
          part.id,
          info.id,
          info.sessionId,
          part.type,
          part.orderIndex,
          info.time.created,
          info.time.updated ?? info.time.created,
          JSON.stringify(part),
        );
    }
  }
  protected prompt(id: string): PromptSubmissionRecord | undefined {
    const r = this.db
      .prepare<PromptSubmissionRow>(
        "SELECT * FROM prompt_submission WHERE prompt_id=?",
      )
      .get(id);
    return r ? promptSubmissionRowToRecord(r) : undefined;
  }
  protected promptBySteerRequest(
    scope: string,
    request: string,
  ): PromptSubmissionRecord | undefined {
    const r = this.db
      .prepare<PromptSubmissionRow>(
        "SELECT * FROM prompt_submission WHERE scope_key=? AND json_extract(steer_receipt,'$.clientRequestId')=?",
      )
      .get(scope, request);
    return r ? promptSubmissionRowToRecord(r) : undefined;
  }
  protected putPrompt(p: PromptSubmissionRecord): void {
    assertSessionWriter(this.db, p.sessionId);
    const changes = this.db
      .prepare(
        "UPDATE prompt_submission SET status='steered',steer_receipt=?,updated_at=?,ended_at=?,edit_lease_id=NULL,edit_lease_owner_id=NULL,edit_lease_expires_at=NULL WHERE prompt_id=? AND status='queued'",
      )
      .run(
        JSON.stringify(p.steerReceipt),
        p.updatedAt,
        p.endedAt ?? null,
        p.promptId,
      );
    if (changes.changes !== 1) conflict("Queued prompt conversion conflict");
  }
  protected requestMessage(id: string): MessageWithParts | undefined {
    const r = this.db
      .prepare<{
        id: string;
      }>(
        "SELECT message_id AS id FROM current_run_request_owner WHERE request_id=?",
      )
      .get(id);
    return r ? this.readMessage(r.id) : undefined;
  }
  protected indexRequest(id: string, messageId: string): void {
    this.db
      .prepare(
        "INSERT INTO current_run_request_owner(request_id,message_id) VALUES(?,?) ON CONFLICT(request_id) DO NOTHING",
      )
      .run(id, messageId);
  }
  protected findSuccessfulRequest(
    input: CurrentRunInputRecord,
  ): string | undefined {
    // Query all attempts, not only firstAttemptRequestId or the UI transcript window.
    return this.db
      .prepare<{ request_id: string }>(
        `
      SELECT owner.request_id FROM message m
      JOIN current_run_request_owner owner ON owner.message_id = m.id
      JOIN json_each(m.data, '$.modelRequests') request
        ON json_extract(request.value, '$.requestId') = owner.request_id
      WHERE m.session_id = ? AND m.context_scope_id IS ? AND json_extract(m.data, '$.runId') = ? AND m.rewound_at IS NULL
        AND m.role = 'assistant' AND json_extract(request.value, '$.runId') = ?
        AND json_extract(request.value, '$.purpose') = 'agent-step'
        AND json_extract(request.value, '$.outcome') = 'success'
        AND EXISTS (SELECT 1 FROM json_each(request.value, '$.inputIds') member WHERE member.value = ?)
      ORDER BY json_extract(request.value, '$.startedAt'), owner.request_id LIMIT 1
    `,
      )
      .get(
        input.sessionId,
        input.contextScopeId ?? null,
        input.runId,
        input.runId,
        input.inputId,
      )?.request_id;
  }
}
