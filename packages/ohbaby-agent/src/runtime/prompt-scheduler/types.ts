import type { ReasoningConfig } from "ohbaby-llm";
import type { UiPromptError } from "ohbaby-sdk";
import { createHash } from "node:crypto";
import type { RemoteSessionWorkspace } from "../../services/session/remote-binding.js";

export type PromptSubmissionStatus =
  | "steered"
  | "queued"
  | "retained"
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface PromptSubmissionRecord {
  /** Original selection, independent of subsequent moves. Never grants access. */
  readonly initialWorkspaceKey?: string;
  readonly images?: readonly import("../../services/prompt-images.js").PromptImageRef[];
  readonly rewoundAt?: string;
  readonly resendOfPromptId?: string;
  readonly namingSource?: import("ohbaby-sdk").UiPromptNamingSource;
  /** Admission-created temporary title; preserved when the queued text changes. */
  readonly titleExpected?: string;
  readonly steerReceipt?: import("./current-run-inputs.js").SteerQueuedPromptReceipt;
  readonly reasoning?: ReasoningConfig;
  /** Absent means resolve the global default when execution starts. */
  readonly modelEntryId?: string;
  readonly promptId: string;
  readonly clientRequestId: string;
  readonly scopeKey: string;
  readonly sessionId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly status: PromptSubmissionStatus;
  readonly runId?: string;
  readonly ownerId?: string;
  readonly ownerPid?: number;
  readonly editLeaseId?: string;
  readonly editLeaseOwnerId?: string;
  readonly editLeaseExpiresAt?: number;
  readonly error?: UiPromptError;
  readonly acceptedAt?: number;
  readonly admissionOrder?: number;
  readonly endTimeSource?: "recovery";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface InitialPromptWorkspaces {
  readonly checkInitialWorkspace?: () => void;
  readonly commitInitialWorkspace?: (sessionId: string) => void;
  readonly initialRemoteWorkspace?: RemoteSessionWorkspace;
  readonly initialWorkspaces?: import("ohbaby-sdk").UiWorkspaceSelection;
}

/** Compare resolved target + ordered roots on retry, not short-lived selection IDs. */
export function initialWorkspaceKey(
  input: InitialPromptWorkspaces,
): string | undefined {
  const remote = input.initialRemoteWorkspace;
  const local = input.initialWorkspaces;
  if (remote) {
    if (
      local &&
      (local.workspaceDirectory !== null ||
        local.additionalWorkspaceDirectories.length)
    ) {
      throw new Error("Cannot mix local and remote workspaces");
    }
    const { host, user, port, expectedIdentity } = remote.target;
    return createHash("sha256")
      .update(
        JSON.stringify([
          "ssh",
          host,
          user,
          port,
          expectedIdentity.account,
          expectedIdentity.fingerprint,
          remote.directories.map((d) => d.key),
        ]),
      )
      .digest("hex");
  }
  if (local?.ssh)
    throw new Error("SSH workspace selection has not been verified");
  if (!local?.workspaceDirectory) return;
  return createHash("sha256")
    .update(
      JSON.stringify([
        "local",
        local.workspaceDirectory,
        local.additionalWorkspaceDirectories,
      ]),
    )
    .digest("hex");
}

export interface AcceptPromptSubmissionInput extends InitialPromptWorkspaces {
  readonly images?: readonly import("../../services/prompt-images.js").PromptImageRef[];
  readonly resendOfPromptId?: string;
  readonly namingSource?: import("ohbaby-sdk").UiPromptNamingSource;
  /** Admission-created temporary title; preserved when the queued text changes. */
  readonly titleExpected?: string;
  readonly reasoning?: ReasoningConfig;
  /** False for inherited reasoning; omitted keeps strict direct-store retry comparison. */
  readonly reasoningExplicit?: boolean;
  /** Absent means resolve the global default when execution starts. */
  readonly modelEntryId?: string;
  /** False for a derived snapshot; omitted keeps strict direct-store retry comparison. */
  readonly modelEntryIdExplicit?: boolean;
  readonly promptId: string;
  readonly clientRequestId: string;
  readonly scopeKey: string;
  readonly sessionId: string;
  readonly userMessageId: string;
  readonly text: string;
  readonly maxQueuedPrompts: number;
}

export interface AcceptPromptSubmissionResult {
  readonly record: PromptSubmissionRecord;
  readonly inserted: boolean;
}

export interface PromptEditLease {
  readonly editLeaseId: string;
  readonly ownerClientId: string;
  readonly expiresAt: number;
  readonly prompt: PromptSubmissionRecord;
}

type PromptTerminalResult =
  | {
      readonly status: "succeeded";
      readonly error?: never;
    }
  | {
      readonly status: "failed";
      readonly error: UiPromptError;
    }
  | {
      readonly status: "cancelled";
      readonly error?: never;
    }
  | {
      readonly status: "interrupted";
      readonly error: UiPromptError;
    };

export type FinishPromptSubmissionInput = PromptTerminalResult & {
  readonly expectedRunId?: string;
  readonly endedAt?: number;
  readonly endTimeSource?: "recovery";
};

export interface PromptHistoryWindow {
  readonly messageIds?: readonly string[];
  readonly runIds?: readonly string[];
}

export interface PromptResubmissionReceipt {
  readonly operationId: string;
  readonly promptId: string;
  readonly userMessageId: string;
  readonly sessionId: string;
  readonly acceptedAt: number;
}

/** Omitting provenance preserves older callers' same-text edits. Null explicitly clears it. */
export function editedNamingSource(
  current: PromptSubmissionRecord,
  text: string,
  source?: PromptSubmissionRecord["namingSource"] | null,
): PromptSubmissionRecord["namingSource"] {
  return source === undefined && text === current.text
    ? current.namingSource
    : (source ?? undefined);
}

export interface ResubmitRetainedPromptInput {
  readonly namingSource?: PromptSubmissionRecord["namingSource"] | null;
  readonly scopeKey: string;
  readonly promptId: string;
  readonly operationId: string;
  readonly editLeaseId: string;
  readonly ownerClientId?: string;
  readonly text: string;
  readonly maxQueuedPrompts: number;
}

export interface ResubmitRetainedPromptResult {
  readonly record: PromptSubmissionRecord;
  readonly receipt: PromptResubmissionReceipt;
  readonly inserted: boolean;
}

export interface RecoverPromptSubmissionsOptions {
  readonly scopeKey?: string;
  readonly sessionId?: string;
  /** Only after the caller has closed this owner's execution admission. */
  readonly includeCurrentOwner?: boolean;
  /** Offline legacy recovery only; absence of an owner is not death evidence. */
  readonly recoverUnknownOwner?: boolean;
}

export interface PromptSubmissionStore {
  markRewound(
    sessionId: string,
    promptIds: readonly string[],
    rewoundAt: string,
  ): Promise<readonly PromptSubmissionRecord[]>;
  resubmitRetained(
    input: ResubmitRetainedPromptInput,
  ): Promise<ResubmitRetainedPromptResult>;
  getResubmissionReceipt(
    scopeKey: string,
    operationId: string,
  ): Promise<PromptResubmissionReceipt | undefined>;
  retainOwnedQueued(scopeKey?: string): Promise<number>;
  recoverAllInterrupted(
    options?: RecoverPromptSubmissionsOptions,
  ): Promise<number>;

  assertCapacity(scopeKey: string, maxQueuedPrompts: number): Promise<void>;
  accept(
    input: AcceptPromptSubmissionInput,
  ): Promise<AcceptPromptSubmissionResult>;
  get(promptId: string): Promise<PromptSubmissionRecord | undefined>;
  getByClientRequestId(
    scopeKey: string,
    clientRequestId: string,
  ): Promise<PromptSubmissionRecord | undefined>;
  acquireEditLease(
    promptId: string,
    ownerClientId: string,
    ttlMs: number,
  ): Promise<PromptEditLease>;
  renewEditLease(
    promptId: string,
    editLeaseId: string,
    ownerClientId: string,
    ttlMs: number,
  ): Promise<PromptEditLease>;
  commitEdit(
    promptId: string,
    editLeaseId: string,
    text: string,
    ownerClientId?: string,
    namingSource?: PromptSubmissionRecord["namingSource"] | null,
  ): Promise<PromptSubmissionRecord>;
  releaseEditLease(
    promptId: string,
    editLeaseId: string,
    ownerClientId?: string,
  ): Promise<PromptSubmissionRecord>;
  cancelQueued(
    promptId: string,
    editLeaseId?: string,
    ownerClientId?: string,
  ): Promise<PromptSubmissionRecord>;
  claim(promptId: string): Promise<PromptSubmissionRecord | null>;
  requeueBusy(promptId: string): Promise<PromptSubmissionRecord>;
  markRunning(promptId: string, runId: string): Promise<PromptSubmissionRecord>;
  finish(
    promptId: string,
    input: FinishPromptSubmissionInput,
  ): Promise<PromptSubmissionRecord>;
  listQueued(scopeKey: string): Promise<readonly PromptSubmissionRecord[]>;
  listVisible(scopeKey: string): Promise<readonly PromptSubmissionRecord[]>;
  /** Unfinished work across all scopes, including a pending workspace move. */
  hasUnfinishedForSession(sessionId: string): Promise<boolean>;
  /** Durable receipt existence, including terminal history without message/run associations. */
  hasForSession(scopeKey: string, sessionId: string): Promise<boolean>;
  /** A session with fully rewound history still owns its existing title. */
  hasRewoundForSession(sessionId: string): Promise<boolean>;
  /** Original admission title remains recoverable even when its prompt was cancelled. */
  getSessionTitleExpected(
    scopeKey: string,
    sessionId: string,
  ): Promise<string | undefined>;
  /** All resend children, including terminal and steered history outside the loaded page. */
  listResendChildren(
    scopeKey: string,
    parentPromptId: string,
  ): Promise<readonly PromptSubmissionRecord[]>;
  listForSession(
    scopeKey: string,
    sessionId: string,
    window?: PromptHistoryWindow,
  ): Promise<readonly PromptSubmissionRecord[]>;
  listScopesWithQueued(): Promise<readonly string[]>;
  /**
   * Moves a session's queued prompts to this owner and scope, keeping ids,
   * text and order. `beforeAdopt` runs in the same write transaction.
   */
  adoptQueuedSession(input: {
    readonly sessionId: string;
    readonly scopeKey: string;
    readonly beforeAdopt?: () => void;
  }): Promise<number>;
  recoverInterrupted(scopeKey: string): Promise<number>;
}

export interface PromptExecutionControls {
  readonly signal: AbortSignal;
  markRunning(runId: string): Promise<void>;
}

export type PromptExecutionResult = PromptTerminalResult & {
  readonly endedAt?: number;
};

export type PromptSubmissionExecutor = (
  prompt: PromptSubmissionRecord,
  controls: PromptExecutionControls,
) => Promise<PromptExecutionResult>;

export function sameReasoning(
  left?: ReasoningConfig,
  right?: ReasoningConfig,
): boolean {
  return left?.enabled === right?.enabled && left?.effort === right?.effort;
}
