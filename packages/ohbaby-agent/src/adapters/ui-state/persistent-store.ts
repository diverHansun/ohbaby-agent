import { uiPromptImageParts } from "../../services/prompt-images.js";
import { normalizeSessionReasoning } from "../../services/session/session-reasoning.js";
import { remoteWorkspaceSummary } from "../../services/session/remote-binding.js";
import { isLocalPrimarySession } from "../../services/session/types.js";
import {
  projectToolResultDetails,
  projectSshCode,
} from "./tool-result-details.js";
import {
  projectToolExecution,
  toolExecutionStatus,
  projectModelActivity,
} from "ohbaby-sdk";
import type {
  UiMessage,
  UiMessagePart,
  UiPermissionRequest,
  UiRun,
  UiRunStatus,
  UiSession,
  UiSnapshot,
  UiToolCall,
} from "ohbaby-sdk";
import type {
  MessageManager,
  MessageWithParts,
  Part,
  ToolPart,
  ToolState,
} from "../../core/message/index.js";
import {
  isContextSummaryPart,
  HIDDEN_TRANSCRIPT_TOOLS,
  isTranscriptPart,
  transcriptText,
} from "../../core/message/origin.js";
import { isInterruptionFactPart } from "../../core/message/interruption.js";
import { SUMMARY_AGENT_NAME } from "../../core/context/constants.js";
import type {
  RunLedger,
  RunLedgerRecord,
  RunStatus,
} from "../../runtime/run-ledger/index.js";
import {
  resolveSessionDisplayTitle,
  isSessionInWorkingDirectory,
  type Session,
  type SessionManager,
} from "../../services/session/index.js";
import { cloneSnapshot } from "./memory-store.js";
import { projectToolUiOutcome } from "./tool-ui-outcome.js";
import type { UiStateStore } from "./types.js";

const DEFAULT_SESSION_LIMIT = 50;
const ACTIVE_RUN_STATUSES = new Set<RunStatus>(["pending", "running"]);
const SESSION_TRANSACTION_ACTIVE_MESSAGE = "Session transaction is active";
const CONTEXT_COMPACTED_TEXT = "Context compacted";

export interface PersistentUiStateStoreOptions {
  readonly sessionManager: Pick<
    SessionManager,
    "get" | "listByWorkingDirectory" | "update"
  > &
    Partial<Pick<SessionManager, "readSettings">>;
  readonly messageManager: Pick<MessageManager, "listBySession">;
  readonly runLedger: RunLedger;
  readonly shellJobStore?: Pick<
    import("../../shell-jobs/store.js").ShellJobStore,
    "get"
  >;
  readonly initialActiveSessionId?: string | null;
  readonly projectRoot: string | (() => Promise<string> | string);
  readonly sessionLimit?: number;
}

interface MutableUiState {
  permissions: UiPermissionRequest[];
  status: UiRunStatus;
}

function toIsoString(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function toolCallStatus(state: ToolState): UiToolCall["status"] {
  return toolStateOutcome(state).status;
}

function toolInput(state: ToolState): Record<string, unknown> {
  return state.input;
}

function toolResultPart(part: ToolPart): UiMessagePart | undefined {
  if (part.state.status === "pending" || part.state.status === "running") {
    return undefined;
  }
  const outcome = toolStateOutcome(part.state);
  const output = part.state.output ?? "";
  // Tool result metadata is stored on state, separately from scheduler metadata.
  const subagent =
    part.tool === "agent" || part.tool === "subagent_run"
      ? part.state.metadata?.subagent
      : undefined;
  const execution =
    typeof subagent === "object" && subagent !== null && "execution" in subagent
      ? subagent.execution
      : undefined;
  return {
    id: part.id,
    metadata: execution
      ? { ...part.metadata, subagent: { execution } }
      : part.metadata,
    result: {
      callId: part.callId,
      execution: projectToolExecution(part.metadata?.execution),
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      output,
      outputAvailable: part.state.output !== undefined,
      ...(outcome.hasErrorSummary ? { hasErrorSummary: true } : {}),
      sshCode: projectSshCode(part.state.metadata),
      details: projectToolResultDetails(
        part.tool,
        part.state.metadata,
        part.state.status,
      ),
    },
    type: "tool-result",
  };
}

function toolStateOutcome(
  state: ToolState,
): ReturnType<typeof projectToolUiOutcome> {
  return projectToolUiOutcome({
    ...(state.status === "error" || state.status === "aborted"
      ? { error: displayToolError(state.error) }
      : {}),
    ...(state.status === "completed" ||
    state.status === "error" ||
    state.status === "aborted"
      ? { metadata: state.metadata }
      : {}),
    status: state.status,
  });
}

function toolPartToUiParts(part: ToolPart): UiMessagePart[] {
  const callPart: UiMessagePart = {
    id: part.id,
    metadata: part.metadata,
    call: {
      id: part.callId,
      input: toolInput(part.state),
      name: part.tool,
      status: toolExecutionStatus(
        projectToolExecution(part.metadata?.execution),
        toolCallStatus(part.state),
      ),
      execution: projectToolExecution(part.metadata?.execution),
    },
    type: "tool-call",
  };
  const resultPart = toolResultPart(part);
  return resultPart ? [callPart, resultPart] : [callPart];
}

function partToUiParts(part: Part): UiMessagePart[] {
  if (!isTranscriptPart(part)) return [];
  if (part.type === "text") {
    return [
      {
        id: part.id,
        text: transcriptText(part),
        type: "text",
        metadata: part.metadata,
      },
      ...uiPromptImageParts(part.media),
    ];
  }
  if (part.type === "reasoning") {
    return [
      {
        id: part.id,
        text: part.text,
        type: "reasoning",
        metadata: part.metadata,
        endReason: part.endReason,
        saveState: "saved",
      },
    ];
  }
  return toolPartToUiParts(part);
}

type OrderedMessagePart = Pick<UiMessagePart, "metadata"> & {
  readonly orderIndex?: number;
};

/** Terminal facts follow saved and still-pending display content, including old records. */
export function compareMessagePartOrder(
  left: OrderedMessagePart,
  right: OrderedMessagePart,
): number {
  const leftTerminal = left.metadata?.kind === "lifecycle-interruption";
  const rightTerminal = right.metadata?.kind === "lifecycle-interruption";
  if (leftTerminal !== rightTerminal) return leftTerminal ? 1 : -1;
  return (
    Number(left.metadata?.sourceOrder ?? left.orderIndex ?? 0) -
    Number(right.metadata?.sourceOrder ?? right.orderIndex ?? 0)
  );
}

/** Overlay only durable facts whose complete owner and tool-call identity matches. */
export function overlayShellJobFacts(
  message: UiMessage,
  sessionId: string,
  store: Pick<import("../../shell-jobs/store.js").ShellJobStore, "get">,
  owner: { rootSessionId: string; contextScopeId: string | null } = {
    rootSessionId: sessionId,
    contextScopeId: null,
  },
): UiMessage {
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (
        part.type !== "tool-result" ||
        part.result.details?.kind !== "bash" ||
        !part.result.details.jobId
      )
        return part;
      const row = store.get(part.result.details.jobId);
      if (
        !row ||
        row.sessionId !== sessionId ||
        row.rootSessionId !== owner.rootSessionId ||
        row.contextScopeId !== owner.contextScopeId ||
        row.messageId !== message.id ||
        row.callId !== part.result.callId ||
        row.status === null
      )
        return part;
      return {
        ...part,
        result: {
          ...part.result,
          details: {
            ...part.result.details,
            mode: row.mode,
            status: row.status,
            stopReason: row.stopReason ?? undefined,
            cleanup: row.cleanup ?? undefined,
            exitCode: row.exitCode ?? undefined,
            outputTruncated: row.outputTruncated,
          },
        },
      };
    }),
  };
}

export function messageToUiMessage(
  message: MessageWithParts,
): UiMessage | undefined {
  // Retired summaries remain durable compaction boundaries; never project their body.
  const summaryPart = message.parts.find(isContextSummaryPart);
  if (message.info.agent === SUMMARY_AGENT_NAME && summaryPart !== undefined) {
    const metadata = summaryPart.metadata;
    const before = metadata?.usageBeforeTokens;
    const after = metadata?.usageAfterTokens;
    const omitted = Array.isArray(metadata?.omittedPartIds)
      ? metadata.omittedPartIds.length
      : 0;
    const estimate =
      typeof before === "number" && typeof after === "number"
        ? `Compacted (estimated): ${Math.round(before).toLocaleString("en-US")} -> ${Math.round(after).toLocaleString("en-US")} tokens`
        : CONTEXT_COMPACTED_TEXT;
    const omission =
      omitted > 0
        ? `; ${String(omitted)} ${omitted === 1 ? "part" : "parts"} omitted`
        : "";
    return {
      createdAt: toIsoString(message.info.time.created),
      id: message.info.id,
      ...(message.info.contextScopeId !== undefined &&
      message.info.role === "assistant" &&
      message.info.modelRequests !== undefined
        ? { modelRequests: message.info.modelRequests }
        : {}),
      parts: [
        {
          text: `${estimate}${omission}`,
          type: "text",
          metadata: { kind: "context-compaction" },
        },
      ],
      role: "system",
    };
  }

  // Context compaction changes model input, while the transcript keeps the original parts.
  const completion = assistantCompletionFields(message.info);
  const parts = message.parts
    .toSorted(compareMessagePartOrder)
    .flatMap((part) =>
      completion.outputLimit && isInterruptionFactPart(part)
        ? []
        : partToUiParts(part),
    );
  // Hidden tools leave no part behind, so say that this step called one:
  // clients must not take its text for a final answer.
  const hiddenToolCalls = message.parts.some(
    (part) => part.type === "tool" && HIDDEN_TRANSCRIPT_TOOLS.has(part.tool),
  );
  if (
    parts.length === 0 &&
    !completion.outputLimit &&
    !(message.info.role === "assistant" && message.info.modelRequests?.length)
  ) {
    return undefined;
  }

  return {
    createdAt: toIsoString(message.info.time.created),
    id: message.info.id,
    parts,
    ...(message.info.runtimeInput
      ? { runtimeInputKind: message.info.runtimeInput.kind }
      : {}),
    role:
      message.info.runtimeInput &&
      message.info.runtimeInput.kind !== "user-steer"
        ? "system"
        : message.info.role,
    runId: message.info.runId,
    ...(message.info.role === "assistant"
      ? { modelRequests: message.info.modelRequests }
      : {}),
    ...completion,
    ...(hiddenToolCalls ? { hiddenToolCalls: true as const } : {}),
  };
}

function assistantCompletionFields(
  info: MessageWithParts["info"],
): Pick<UiMessage, "finishReason" | "status" | "outputLimit"> {
  if (info.role !== "assistant") {
    return {};
  }

  const status =
    info.error !== undefined
      ? "error"
      : info.time.completed !== undefined
        ? "completed"
        : undefined;

  return {
    ...(info.error?.name === "MessageOutputLengthError" && info.error.kind
      ? { outputLimit: info.error.kind }
      : {}),
    ...(info.finish === undefined ? {} : { finishReason: info.finish }),
    ...(status === undefined ? {} : { status }),
  };
}

function sessionToUiSession(input: {
  readonly session: Session;
  readonly messages: readonly MessageWithParts[];
  readonly shellJobStore?: Pick<
    import("../../shell-jobs/store.js").ShellJobStore,
    "get"
  >;
}): UiSession {
  return {
    createdAt: toIsoString(input.session.createdAt),
    id: input.session.id,
    ...(input.session.sideChat ? { isSideChat: true } : {}),
    messages: input.messages
      .map(messageToUiMessage)
      .filter((message): message is UiMessage => message !== undefined)
      .map((message) =>
        input.shellJobStore
          ? overlayShellJobFacts(message, input.session.id, input.shellJobStore)
          : message,
      ),
    workingDirectory: input.session.workingDirectory,
    workspaceDirectory: input.session.workspaceDirectory ?? null,
    ...(input.session.remoteWorkspace && {
      remoteWorkspace: remoteWorkspaceSummary(input.session.remoteWorkspace),
    }),
    additionalWorkspaceDirectories:
      input.session.additionalWorkspaceDirectories,
    executionMode: input.session.executionMode ?? "auto",
    permissionLevel: input.session.permissionLevel ?? "default",
    reasoning: normalizeSessionReasoning(input.session.reasoning),
    modelEntryId: input.session.modelEntryId,
    title: resolveSessionDisplayTitle({
      messages: input.messages,
      title: input.session.title,
    }),
    updatedAt: toIsoString(input.session.updatedAt),
  };
}

function runStatusToUiStatus(record: RunLedgerRecord): UiRunStatus {
  if (record.status === "pending" || record.status === "running") {
    return { kind: "running", runId: record.runId };
  }
  if (
    record.status === "succeeded" ||
    record.status === "cancelled" ||
    (record.status === "interrupted" &&
      (record.error === "user-stop" || record.error === "service-shutdown"))
  ) {
    return { kind: "idle" };
  }
  return {
    kind: "error",
    message: record.error ?? `Run ${record.status}`,
    recoverable: true,
  };
}

export function runToUiRun(record: RunLedgerRecord): UiRun {
  return {
    ...(record.errorData === undefined
      ? {}
      : { error: { ...record.errorData } }),
    trigger: record.triggerSource,
    ...(record.status === "pending" || record.status === "running"
      ? {}
      : { outcome: record.status }),
    id: record.runId,
    sessionId: record.sessionId,
    inputsCloseReason: record.inputsCloseReason,
    endedAt:
      record.endedAt === undefined ? undefined : toIsoString(record.endedAt),
    endTimeSource: record.endTimeSource,
    startedAt: toIsoString(record.startedAt ?? record.createdAt),
    status: runStatusToUiStatus(record),
    updatedAt: toIsoString(
      record.endedAt ?? record.startedAt ?? record.createdAt,
    ),
  };
}

function displayToolError(error: string): string {
  try {
    const parsed = JSON.parse(error) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof parsed.error === "object" &&
      parsed.error !== null &&
      "message" in parsed.error &&
      typeof parsed.error.message === "string"
    ) {
      return parsed.error.message;
    }
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "message" in parsed &&
      typeof parsed.message === "string"
    ) {
      return parsed.message;
    }
  } catch {
    // Stored errors are often plain strings; keep them as-is.
  }
  return error;
}

function clonePermission(request: UiPermissionRequest): UiPermissionRequest {
  return {
    ...request,
    choices: request.choices.map((choice) => ({ ...choice })),
  };
}

function isActiveRun(record: RunLedgerRecord): boolean {
  return ACTIVE_RUN_STATUSES.has(record.status);
}

function isSessionTransactionActiveError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes(SESSION_TRANSACTION_ACTIVE_MESSAGE)
  );
}

async function afterAsyncBoundary(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function withSessionTransactionRetry<T>(
  operation: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isSessionTransactionActiveError(error) || attempt >= 20) {
        throw error;
      }
      await afterAsyncBoundary();
    }
  }
}

async function validateRunProjection(
  runLedger: RunLedger,
  run: UiRun,
): Promise<void> {
  const existing = await runLedger.get(run.id);
  if (!existing) {
    throw new Error(`Run ${run.id} is missing from the run ledger`);
  }
  if (existing.sessionId !== run.sessionId) {
    throw new Error(
      `Run id ${run.id} already belongs to session ${existing.sessionId}`,
    );
  }
}

export function createPersistentUiStateStore(
  options: PersistentUiStateStoreOptions,
): UiStateStore {
  const mutable: MutableUiState = {
    permissions: [],
    status: { kind: "idle" },
  };
  const sessionLimit = options.sessionLimit ?? DEFAULT_SESSION_LIMIT;
  let activeSessionId = options.initialActiveSessionId ?? null;

  async function currentProjectRoot(): Promise<string> {
    if (typeof options.projectRoot === "function") {
      return options.projectRoot();
    }
    return options.projectRoot;
  }

  function isInCurrentProject(session: Session, projectRoot: string): boolean {
    // A session moving here is visible before its first turn in this workspace.
    return isSessionInWorkingDirectory(session, projectRoot);
  }

  async function readUiSession(session: Session): Promise<UiSession> {
    return sessionToUiSession({
      messages: await options.messageManager.listBySession(session.id),
      session,
      shellJobStore: options.shellJobStore,
    });
  }

  async function readRuns(
    sessions: readonly Session[],
  ): Promise<RunLedgerRecord[]> {
    const runGroups = await Promise.all(
      sessions.map((session) => options.runLedger.listBySession(session.id)),
    );
    return runGroups
      .flat()
      .sort((left, right) => right.createdAt - left.createdAt);
  }

  async function readSessions(): Promise<{
    readonly activeSessionId: string | null;
    readonly sessions: readonly Session[];
  }> {
    const projectRoot = await currentProjectRoot();
    const selectedActiveSessionId = activeSessionId;
    const recentSessions = (
      await withSessionTransactionRetry(() =>
        options.sessionManager.listByWorkingDirectory(projectRoot, {
          limit: sessionLimit,
          status: "active",
        }),
      )
    ).filter(isLocalPrimarySession);
    if (
      selectedActiveSessionId === null ||
      recentSessions.some((session) => session.id === selectedActiveSessionId)
    ) {
      return {
        activeSessionId: selectedActiveSessionId,
        sessions: recentSessions,
      };
    }

    const activeSession = await withSessionTransactionRetry(() =>
      options.sessionManager.get(selectedActiveSessionId),
    );
    if (
      activeSession?.status !== "active" ||
      !isLocalPrimarySession(activeSession) ||
      !isInCurrentProject(activeSession, projectRoot)
    ) {
      return {
        activeSessionId: null,
        sessions: recentSessions,
      };
    }

    return {
      activeSessionId: selectedActiveSessionId,
      sessions: [...recentSessions, activeSession],
    };
  }

  function snapshotStatus(input: {
    readonly activeSessionId: string | null;
    readonly runs: readonly RunLedgerRecord[];
  }): UiRunStatus {
    if (mutable.status.kind !== "idle") {
      return { ...mutable.status };
    }
    if (input.activeSessionId === null) {
      return { kind: "idle" };
    }
    const activeRun = input.runs.find(
      (run) => run.sessionId === input.activeSessionId && isActiveRun(run),
    );
    return activeRun
      ? { kind: "running", runId: activeRun.runId }
      : { kind: "idle" };
  }

  return {
    requiresServiceManagersForWrites: true,
    readSessionSettings(
      id,
    ): Pick<UiSession, "executionMode" | "permissionLevel"> {
      if (!options.sessionManager.readSettings)
        throw new Error("Session settings are unavailable");
      const { mode, level } = options.sessionManager.readSettings(id);
      return { executionMode: mode, permissionLevel: level };
    },
    runLedger: options.runLedger,

    async hasRun(runId: string): Promise<boolean> {
      return (await options.runLedger.get(runId)) !== undefined;
    },

    async getActiveSessionId(): Promise<string | null> {
      return (await readSessions()).activeSessionId;
    },

    async getSessionIndex(): Promise<readonly Omit<UiSession, "messages">[]> {
      const projectRoot = await currentProjectRoot();
      const sessions = (
        await withSessionTransactionRetry(() =>
          options.sessionManager.listByWorkingDirectory(projectRoot, {
            status: "active",
          }),
        )
      ).filter(isLocalPrimarySession);
      return sessions.map((session) => ({
        executionMode: session.executionMode ?? "auto",
        permissionLevel: session.permissionLevel ?? "default",
        workspaceDirectory: session.workspaceDirectory ?? null,
        ...(session.remoteWorkspace && {
          remoteWorkspace: remoteWorkspaceSummary(session.remoteWorkspace),
        }),
        additionalWorkspaceDirectories: session.additionalWorkspaceDirectories,
        id: session.id,
        title: session.title,
        ...(session.sideChat ? { isSideChat: true } : {}),
        workingDirectory: session.workingDirectory,
        createdAt: new Date(session.createdAt).toISOString(),
        updatedAt: new Date(session.updatedAt).toISOString(),
      }));
    },

    async readSnapshot(): Promise<UiSnapshot> {
      const { activeSessionId, sessions } = await readSessions();
      const runs = await readRuns(sessions);
      const uiSessions = await Promise.all(sessions.map(readUiSession));
      const snapshot: UiSnapshot = {
        serverNow: Date.now(),
        activeSessionId,
        permissions: mutable.permissions.map(clonePermission),
        runs: runs.map((record) => {
          const run = runToUiRun(record);
          return {
            ...run,
            modelActivity: projectModelActivity(
              run,
              uiSessions.find((session) => session.id === run.sessionId)
                ?.messages ?? [],
            ),
          };
        }),
        sessions: uiSessions,
        status: snapshotStatus({ activeSessionId, runs }),
      };
      return cloneSnapshot(snapshot);
    },

    async getSession(sessionId: string): Promise<UiSession | undefined> {
      const session = await withSessionTransactionRetry(() =>
        options.sessionManager.get(sessionId),
      );
      const projectRoot = await currentProjectRoot();
      return session &&
        isLocalPrimarySession(session) &&
        isInCurrentProject(session, projectRoot)
        ? readUiSession(session)
        : undefined;
    },

    upsertSession(_session: UiSession): Promise<void> {
      // Persisted metadata belongs to SessionManager. Projection snapshots may
      // be stale after a concurrent rename and must never write titles back.
      return Promise.resolve();
    },

    setActiveSessionId(sessionId: string | null): Promise<void> {
      activeSessionId = sessionId;
      return Promise.resolve();
    },

    addRun(run: UiRun): Promise<void> {
      return validateRunProjection(options.runLedger, run);
    },

    updateRun(run: UiRun): Promise<void> {
      return validateRunProjection(options.runLedger, run);
    },

    upsertPermission(request: UiPermissionRequest): Promise<void> {
      const cloned = clonePermission(request);
      const index = mutable.permissions.findIndex(
        (permission) => permission.id === cloned.id,
      );
      if (index === -1) {
        mutable.permissions = [...mutable.permissions, cloned];
      } else {
        mutable.permissions = mutable.permissions.map((permission, current) =>
          current === index ? cloned : permission,
        );
      }
      return Promise.resolve();
    },

    removePermission(requestId: string): Promise<void> {
      mutable.permissions = mutable.permissions.filter(
        (permission) => permission.id !== requestId,
      );
      return Promise.resolve();
    },

    setStatus(status: UiRunStatus): Promise<void> {
      mutable.status = { ...status };
      return Promise.resolve();
    },

    updateStatusForActiveSession(
      sessionId: string | null,
      updater: (status: UiRunStatus) => UiRunStatus | undefined,
    ): UiRunStatus | undefined {
      if (activeSessionId !== sessionId) {
        return undefined;
      }
      const updated = updater({ ...mutable.status });
      if (updated === undefined) {
        return undefined;
      }
      mutable.status = { ...updated };
      return { ...updated };
    },
  };
}
