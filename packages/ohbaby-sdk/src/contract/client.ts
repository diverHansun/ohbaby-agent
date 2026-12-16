import type {
  UiShellJobReadClient,
  UiShellJobCommandClient,
} from "./shell-job.js";
import type {
  UiSubagentConversationQuery,
  UiSubagentConversationUnwatchQuery,
  UiSubagentReadClient,
} from "./subagent.js";
import type {
  UiPermissionEvent,
  UiPermissionSnapshot,
  UiPermissionSnapshotQuery,
  UiPermissionResponseContext,
  UiSessionIndexEntry,
} from "./permission.js";
import type { UiReasoningConfig } from "./connect-model.js";
import type { UiSessionRecoveryClient } from "./session-view.js";
import type { UiSubagentInstanceClient } from "./subagent-instance.js";
import type { UiSession } from "./snapshot.js";
import type {
  UiCommandCompletion,
  UiSlashCommandCatalog,
  UiSlashCommandInvocation,
  UiSlashCommandSurface,
} from "../slash-command/types.js";
import type {
  UiCompactSessionOptions,
  UiCompactSessionResult,
} from "./compact.js";
import type { UiEvent } from "./events.js";
import type { UiInteractionResponse } from "./interaction.js";
import type { UiContextWindowUsage } from "./context-window.js";
import type {
  UiCurrentModelConfig,
  UiConnectModelInput,
  UiConnectModelResult,
  UiProbeModelContextWindowInput,
  UiProbeModelContextWindowResult,
} from "./connect-model.js";
import type {
  UiSetSearchApiKeyInput,
  UiSetSearchApiKeyResult,
} from "./connect-search.js";
import type { UiPermissionResponse, UiSnapshot } from "./snapshot.js";
import type {
  UiPermissionLevel,
  UiPermissionMode,
  UiPermissionState,
} from "./snapshot.js";
import type {
  UiSteerQueuedPromptInput,
  UiSteerQueuedPromptResult,
  UiResendSteerInput,
  UiCancelQueuedPromptInput,
  UiAcquirePromptEditLeaseInput,
  UiEditQueuedPromptInput,
  UiResubmitRetainedPromptInput,
  UiPromptResubmissionReceipt,
  UiPromptCompletion,
  UiPromptReceipt,
  UiPromptEditLease,
  UiReleasePromptEditLeaseInput,
  UiRenewPromptEditLeaseInput,
  UiPromptSubmission,
} from "./prompt.js";

export interface SubmitPromptOptions {
  readonly initialPermission?: import("./daemon-startup-intent.js").UiInitialPermission;
  readonly images?: readonly import("./prompt-images.js").UiPromptImage[];
  readonly namingSource?: import("./prompt.js").UiPromptNamingSource;
  readonly reasoning?: UiReasoningConfig;
  readonly modelEntryId?: string;
  readonly clientRequestId?: string;
  readonly sessionId?: string;
}

export interface UiWaitForPromptOptions {
  readonly signal?: AbortSignal;
}

export interface UiSubmitPromptAndWaitOptions extends SubmitPromptOptions {
  readonly signal?: AbortSignal;
}

export async function submitPromptAndWait(
  client: {
    submitPromptAccepted(
      text: string,
      options?: SubmitPromptOptions,
    ): Promise<UiPromptReceipt>;
    waitForPrompt(
      promptId: string,
      options?: UiWaitForPromptOptions,
    ): Promise<UiPromptCompletion>;
  },
  text: string,
  options?: UiSubmitPromptAndWaitOptions,
): Promise<UiPromptCompletion> {
  const { signal, ...submitOptions } = options ?? {};
  const receipt = await client.submitPromptAccepted(text, submitOptions);
  return client.waitForPrompt(receipt.promptId, { signal });
}

export type UiRewindSkipReason =
  | "no-backup"
  | "backup-lost"
  | "not-a-file"
  | "unreadable";
export interface UiRewindSkippedFile {
  readonly path: string;
  readonly reason: UiRewindSkipReason;
}
export interface UiPreviewRewindInput {
  readonly sessionId: string;
  readonly promptId: string;
}
export interface UiRewindPlanScope {
  readonly direction: "rewind" | "undo";
  readonly revision: number;
  readonly sensitiveAccess: readonly {
    readonly path: string;
    readonly operations: readonly (
      | "read"
      | "create"
      | "overwrite"
      | "delete"
    )[];
  }[];
  readonly directDeletes: readonly {
    readonly path: string;
    readonly sensitive: boolean;
  }[];
  readonly conditionalDeletes: readonly {
    readonly path: string;
    readonly sensitive: boolean;
    readonly condition: "restore_failed";
  }[];
}

// Older daemons only return the file count, conflicts, unavailable files and hash.
export interface UiPreviewRewindResult extends Partial<UiRewindPlanScope> {
  readonly changedFileCount: number;
  readonly planHash: string;
  readonly conflicts: readonly {
    path: string;
    reason: "modified" | "outside-workspace";
  }[];
  readonly unavailable: readonly UiRewindSkippedFile[];
}
export interface UiRewindConfirmation {
  readonly planHash?: string;
  /** Set only after the user confirms the listed operations for this exact plan. */
  readonly confirmed?: true;
}
export interface UiPreviewUndoRewindInput {
  readonly sessionId: string;
  readonly revision: number;
}
export interface UiUndoRewindInput
  extends UiPreviewUndoRewindInput, UiRewindConfirmation {}
export interface UiRewindClient {
  previewRewind(input: UiPreviewRewindInput): Promise<UiPreviewRewindResult>;
  previewUndoRewind(
    input: UiPreviewUndoRewindInput,
  ): Promise<UiPreviewRewindResult>;
  checkUndoRewind(
    input: UiPreviewUndoRewindInput,
  ): Promise<{ available: boolean }>;
  undoRewind(
    input: UiUndoRewindInput,
  ): Promise<{ sessionId: string; revision: number }>;
}

export interface UiRewindSessionInput extends UiRewindConfirmation {
  readonly files?: "restore" | "force";
  readonly sessionId: string;
  readonly promptId: string;
  /** If present, admit a replacement prompt after rewinding. */
  readonly text?: string;
}

export interface UiRewindSessionResult {
  readonly restoredImages?: readonly import("./prompt-images.js").UiPromptImage[];
  readonly undoRewindRevision?: number;
  readonly files?: { readonly skipped: readonly UiRewindSkippedFile[] };
  readonly sessionId: string;
  readonly restoredText: string;
  readonly prompt?: UiPromptReceipt;
  /** Admission failed after the rewind committed. */
  readonly sendError?: { readonly code: string; readonly message: string };
}

export interface UiForkSessionInput {
  readonly sessionId: string;
  /** Omit to fork from the most recent eligible answer. */
  readonly runId?: string;
}

export interface UiForkSessionResult {
  readonly sessionId: string;
  readonly title: string;
}

export interface UiOpenedSideChat {
  readonly sideChatId: string;
  readonly title: string;
  readonly boundaryMessageId: string;
}

export interface UiSideChatEntry extends UiOpenedSideChat {
  readonly createdAt: string;
  /** Workspace to use when reconnecting to this side chat. */
  readonly workingDirectory: string;
}

export interface UiArchiveSessionInput {
  readonly sessionId: string;
}

export interface UiRenameSessionInput {
  readonly sessionId: string;
  readonly title: string;
}

export interface UiExportSessionInput {
  readonly sessionId: string;
  readonly format: "html" | "jsonl";
}

export interface UiSessionExport {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
  readonly messageCount: number;
}

export interface UiPermissionUpdate {
  readonly sessionId: string;
  readonly level?: UiPermissionLevel;
  readonly mode?: UiPermissionMode;
}

export interface UiListCommandsQuery {
  /** Omit for the local active session; null selects the current instance draft. */
  readonly sessionId?: string | null;
  readonly surface: UiSlashCommandSurface;
}

export type UiEventHandler = (event: UiEvent) => void;
export type UiUnsubscribe = () => void;

export interface UiQueryClient
  extends
    Partial<UiShellJobReadClient>,
    Partial<UiSessionRecoveryClient>,
    Partial<UiSubagentReadClient>,
    Partial<Pick<UiSubagentInstanceClient, "listSubagentInstances">> {
  /** Local daemon source for the authenticated, message-scoped image preview. */
  readPromptImage?(
    sessionId: string,
    messageId: string,
    imageId: string,
  ): Promise<
    | {
        readonly mimeType: string;
        readonly bytes: Uint8Array;
      }
    | undefined
  >;
  listSideChats(input: { readonly mainSessionId: string }): Promise<{
    readonly sideChats: readonly UiSideChatEntry[];
  }>;
  exportSession(input: UiExportSessionInput): Promise<UiSessionExport>;
  /** Explicit selection/startup barrier; never called by read endpoints. */
  initializeSession?(sessionId: string): Promise<void>;
  getSelectedSessionId(options?: {
    readonly signal?: AbortSignal;
  }): Promise<string | null>;
  getSessionIndex(options?: {
    readonly signal?: AbortSignal;
  }): Promise<readonly UiSessionIndexEntry[]>;
  getPermissionSnapshot(
    input: UiPermissionSnapshotQuery,
  ): Promise<UiPermissionSnapshot>;
  subscribePermissionEvents(
    handler: (event: UiPermissionEvent) => void,
    onError?: (error: unknown) => void,
  ): UiUnsubscribe;
  getSnapshot(): Promise<UiSnapshot>;
  getContextWindowUsage(input: {
    readonly sessionId: string;
  }): Promise<UiContextWindowUsage | null>;
  subscribeEvents(handler: UiEventHandler): UiUnsubscribe;
  listCommands(query: UiListCommandsQuery): Promise<UiSlashCommandCatalog>;
  waitForPrompt(
    promptId: string,
    options?: UiWaitForPromptOptions,
  ): Promise<UiPromptCompletion>;
  /**
   * The model the next turn uses. With `sessionId`, the session's choice or
   * the default (`modelEntryId` is ignored); otherwise this entry or the default.
   */
  getCurrentModel(input?: {
    readonly sessionId?: string;
    /** A draft's choice before it has a session (TUI `/models`). */
    readonly modelEntryId?: string;
  }): Promise<UiCurrentModelConfig | null>;
  probeModelContextWindow(
    input: UiProbeModelContextWindowInput,
  ): Promise<UiProbeModelContextWindowResult>;
}

export interface UiPromptCommandClient {
  submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<UiPromptReceipt>;
  submitPromptAndWait(
    text: string,
    options?: UiSubmitPromptAndWaitOptions,
  ): Promise<UiPromptCompletion>;
}

export interface UiPromptQueueCommandClient {
  resubmitRetainedPrompt(
    input: UiResubmitRetainedPromptInput,
  ): Promise<UiPromptResubmissionReceipt>;
  steerQueuedPrompt(
    input: UiSteerQueuedPromptInput,
  ): Promise<UiSteerQueuedPromptResult>;
  resendSteerInput(input: UiResendSteerInput): Promise<UiPromptReceipt>;
  editQueuedPrompt(input: UiEditQueuedPromptInput): Promise<UiPromptSubmission>;
  cancelQueuedPrompt(
    input: UiCancelQueuedPromptInput,
  ): Promise<UiPromptSubmission>;
  acquirePromptEditLease(
    input: UiAcquirePromptEditLeaseInput,
  ): Promise<UiPromptEditLease>;
  renewPromptEditLease(
    input: UiRenewPromptEditLeaseInput,
  ): Promise<UiPromptEditLease>;
  releasePromptEditLease(
    input: UiReleasePromptEditLeaseInput,
  ): Promise<UiPromptSubmission>;
}

export interface UiCommandClient
  extends
    Partial<UiRewindClient>,
    Partial<UiShellJobCommandClient>,
    UiPromptCommandClient,
    UiPromptQueueCommandClient,
    Partial<Pick<UiSubagentInstanceClient, "stopSubagent">> {
  createSession(input?: {
    /** Preferred primary session to reuse when it is authoritatively empty. */
    readonly reuseSessionId?: string;
    /**
     * When present, any other authoritatively empty primary session in the
     * current project may be reused, except the listed ones (for example
     * sessions currently bound by other live clients).
     */
    readonly reuseInactiveEmpty?: {
      readonly excludeSessionIds: readonly string[];
    };
  }): Promise<UiSessionCreationResult>;
  selectSession(sessionId: string): Promise<void>;
  compactSession(
    options?: UiCompactSessionOptions,
  ): Promise<UiCompactSessionResult>;
  rewindSession(input: UiRewindSessionInput): Promise<UiRewindSessionResult>;
  forkSession(input: UiForkSessionInput): Promise<UiForkSessionResult>;
  openSideChat(input: {
    readonly mainSessionId: string;
  }): Promise<UiOpenedSideChat>;
  closeSideChat(input: { readonly sideChatId: string }): Promise<void>;
  archiveSession(input: UiArchiveSessionInput): Promise<void>;
  updateSessionModel(input: {
    readonly sessionId: string;
    readonly modelEntryId: string | null;
  }): Promise<UiSession>;
  selectDefaultModel(
    entryId: string,
  ): Promise<import("./settings.js").UiSettingsModelsResponse>;
  selectSubagentModel(input: {
    readonly entryId: string | null;
    readonly reasoning?: UiReasoningConfig;
  }): Promise<import("./settings.js").UiSettingsModelsResponse>;
  updateSessionReasoning(input: {
    readonly sessionId: string;
    readonly reasoning: UiReasoningConfig | null;
  }): Promise<UiSession>;
  /** Renames a primary session without changing its place in the list. */
  renameSession(input: UiRenameSessionInput): Promise<UiSession>;
  connectModel(input: UiConnectModelInput): Promise<UiConnectModelResult>;
  setSearchApiKey(
    input: UiSetSearchApiKeyInput,
  ): Promise<UiSetSearchApiKeyResult>;
  setPermission(input: UiPermissionUpdate): Promise<UiPermissionState>;
  executeCommand(
    invocation: UiSlashCommandInvocation,
    options?: { readonly signal?: AbortSignal },
  ): Promise<UiCommandCompletion>;
  respondPermission(
    requestId: string,
    response: UiPermissionResponse,
    context?: UiPermissionResponseContext,
  ): Promise<void>;
  respondInteraction(
    interactionId: string,
    response: UiInteractionResponse,
  ): Promise<void>;
  abortRun(runId: string): Promise<void>;
}

/** Outcome of a create request; `created` is omitted by older backends. */
export interface UiSessionCreationResult extends UiSessionIndexEntry {
  readonly created?: boolean;
}

/**
 * Complete production backend capability. Queue management is mandatory.
 */
export interface UiBackendClient extends UiQueryClient, UiCommandClient {
  /** Internal source lifetime hooks; not exposed by daemon transport. */
  retainSubagentConversation?(
    input: UiSubagentConversationQuery & { readonly watchId: string },
  ): Promise<void>;
  releaseSubagentConversation?(
    input: UiSubagentConversationUnwatchQuery,
  ): Promise<void>;
  /**
   * Internal: rejects with code SESSION_MOVED and `targetDirectory` when the
   * session's next turn belongs to another workspace directory.
   */
  assertSessionRoutable?(sessionId: string): Promise<void>;
}
