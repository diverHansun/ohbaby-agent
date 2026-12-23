import type {
  DaemonStartupIntent,
  FilesSseEvent,
  UiEvent,
  SessionSyncState,
  UiSessionControl,
  UiPermissionBinding,
  UiInitialPermission,
  UiPermissionSnapshot,
  UiSessionIndexEntry,
  PermissionSyncState,
  UiReasoningConfig,
  UiCompactSessionResult,
  UiContextWindowUsage,
  UiCurrentModelConfig,
  UiPermissionLevel,
  UiPermissionMode,
  UiPermissionResponse,
  UiPermissionState,
  UiPromptCompletion,
  UiPromptReceipt,
  UiPromptEditLease,
  UiPromptSubmission,
  UiWebCommandCatalog,
  UiSlashCommandInvocation,
  UiSlashCommandOutput,
  UiSnapshot,
  UiDefaultDirectory,
  UiSshGroup,
} from "ohbaby-sdk";

export type WebStartupIntent = DaemonStartupIntent;

export interface OhbabyBootstrapConfig {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly directory?: string;
  /** Lets this page manage SSH; absent on pages the host does not trust with it. */
  readonly sshManagementToken?: string;
  readonly startupIntent?: WebStartupIntent;
  readonly token: string;
}

export interface WorkspaceScopeSummary {
  readonly available: boolean;
  readonly directory: string;
  readonly lastOpenedAt: number;
  readonly loaded: boolean;
  readonly position: number;
}

export interface WorkspaceSnapshot {
  readonly scopes: readonly WorkspaceScopeSummary[];
  readonly selectedDirectory: string | null;
}

export interface WorkspaceScopesResponse {
  readonly ok: true;
  /** Absent only when the daemon has no workspace registry. */
  readonly defaultDirectory?: UiDefaultDirectory;
  /** Folders on SSH devices that have chats, most recent first. */
  readonly remoteGroups?: readonly UiSshGroup[];
  readonly scopes: readonly WorkspaceScopeSummary[];
}

export interface WorkspaceOpenResponse {
  readonly ok: true;
  readonly scope: WorkspaceScopeSummary;
}

export interface DirectoryPickerRoot {
  readonly directory: string;
  readonly name: string;
}

export interface DirectoryPickerRootsResponse {
  readonly ok: true;
  readonly roots: readonly DirectoryPickerRoot[];
}

export interface DirectoryPickerEntry {
  readonly directory: string;
  readonly name: string;
}

export interface DirectoryPickerListResponse {
  readonly children: readonly DirectoryPickerEntry[];
  readonly directory: string;
  readonly ok: true;
  readonly parent: string | null;
}

export type ConnectionNotice = "lost" | "restarted";

export type ConnectionState =
  | "connecting"
  | "live"
  | "reconnecting"
  | "resyncing"
  | "disconnected";

export interface ViewState {
  readonly commandNotices: readonly CommandNotice[];
  readonly commandCatalogVersion: string | null;
  readonly lastAppliedSeqNum: number;
  readonly reasoningByMessageId: Record<string, ReasoningViewState>;
  readonly snapshot: UiSnapshot | null;
}

export interface ReasoningViewState {
  readonly content: string;
  readonly folded: boolean;
}

export interface CommandNotice {
  readonly commandId: string;
  readonly createdAt: string;
  readonly id: string;
  readonly kind: "error" | "running" | "success";
  readonly markdown?: string;
  readonly output?: CommandOutput;
  readonly outputs?: readonly CommandOutput[];
  readonly path: readonly string[];
  readonly sessionId?: string;
  readonly text?: string;
}

export interface UnknownPromptRequest {
  readonly directory: string;
  readonly runtimeEpoch: string;
  readonly clientRequestId: string;
  readonly sessionId?: string;
  readonly status: "unknown" | "epoch-changed";
  /** Transient UI state; never persisted with the unresolved identity. */
  readonly submitting?: boolean;
}
export interface StoreSnapshot {
  readonly durationSample?: {
    readonly serverNow: number;
    readonly receivedAt: number;
  };
  readonly sessionSync: SessionSyncState;
  readonly sessionControl: UiSessionControl | null;
  readonly historyState: "loading" | "ready" | "error";
  readonly historyError?: string;
  readonly historyBefore?: string;
  readonly historyHasMore: boolean;
  readonly historyStale: boolean;
  /** Changes when detached pages from the previous history can no longer be displayed. */
  readonly historyGeneration: number;
  readonly unknownPromptRequests: readonly UnknownPromptRequest[];
  /** A first send confirmed by receipt lookup. Opening that chat is opt-in. */
  readonly recoveredDraft?: {
    readonly clientRequestId: string;
    readonly sessionId: string;
    readonly directory: string;
  };
  readonly permissionSync: PermissionSyncState;
  /** Chats another window is running, as the daemon last told this client. */
  readonly occupiedSessionIds: readonly string[];
  /** Explicit choices for the current unsent draft. */
  readonly draftPermission?: UiInitialPermission;
  readonly sessionSettingsSupported: boolean;
  readonly autoReviewSupported: boolean;
  readonly sessionIndex: readonly UiSessionIndexEntry[];
  readonly connectionState: ConnectionState;
  /**
   * What the page says once the connection has stayed down: `lost` after
   * about ten seconds without it, `restarted` when the daemon no longer knows
   * this page. Owned by the connection; null while it is fine or recovering.
   */
  readonly connectionNotice: ConnectionNotice | null;
  readonly currentModel: UiCurrentModelConfig | null;
  /** True once the current model was read; `currentModel: null` then means none is configured. */
  readonly currentModelLoaded: boolean;
  readonly error: string | null;
  readonly view: ViewState;
}

export interface RegisterClientResponse extends UiPermissionBinding {
  readonly sessionSettings?: boolean;
  readonly autoReview?: boolean;
  readonly clientId: string;
  readonly ok: true;
}

export interface PermissionSnapshotResponse {
  readonly ok: true;
  readonly snapshot: UiPermissionSnapshot;
}
export interface SessionIndexResponse {
  readonly ok: true;
  readonly sessions: readonly UiSessionIndexEntry[];
}
export interface BindingResponse extends UiPermissionBinding {
  readonly runtimeEpoch?: string;
  readonly sessionRecoveryVersion?: number;
  readonly subagentConversationVersion?: number;
  readonly ok: true;
}

export interface SnapshotResponse {
  readonly ok: true;
  readonly seqNum: number;
  readonly snapshot: UiSnapshot;
}

export interface PromptAcceptedResponse extends UiPromptReceipt {
  readonly ok: true;
}

export interface PromptCompletionResponse {
  readonly completion: UiPromptCompletion;
  readonly ok: true;
}

export interface PromptMutationResponse {
  readonly ok: true;
  readonly prompt: UiPromptSubmission;
}

export interface PromptLeaseResponse {
  readonly lease: UiPromptEditLease;
  readonly ok: true;
}

export interface OkResponse {
  readonly ok: true;
}

export interface CommandCatalogResponse {
  readonly catalog: UiWebCommandCatalog;
  readonly ok: true;
}

export interface CurrentModelResponse {
  readonly model: UiCurrentModelConfig | null;
  readonly ok: true;
}

export interface ContextWindowUsageResponse {
  readonly ok: true;
  readonly usage: UiContextWindowUsage | null;
}

export interface CompactSessionRequest {
  readonly force?: boolean;
  readonly instructions?: string;
}

export interface CompactSessionResponse {
  readonly compact: UiCompactSessionResult;
  readonly ok: true;
}

export interface PermissionStateResponse {
  readonly ok: true;
  readonly permission: UiPermissionState;
}

export type WebSseEvent =
  | {
      readonly type: "hello";
      readonly sessionSettings?: boolean;
      readonly autoReview?: boolean;
      readonly heartbeatIntervalMs?: number;
      readonly runtimeEpoch?: string;
      readonly sessionRecoveryVersion?: number;
      readonly subagentConversationVersion?: number;
      readonly permissionEpoch: string;
      readonly rootSessionId: string | null;
      readonly bindingGeneration: number;
      readonly clientId: string;
      /** Another window holds `rootSessionId`; absent means it does not. */
      readonly sessionOccupied?: boolean;
    }
  | {
      readonly type: "ui.event";
      readonly event: UiEvent;
    }
  | {
      readonly type: "resync-required";
      readonly maxSeqNum: number;
      readonly minSeqNum: number;
    }
  | {
      readonly type: "error";
      readonly message: string;
    }
  | FilesSseEvent;

export interface SubmitPromptRequest {
  readonly initialPermission?: UiInitialPermission;
  /** The new chat's folders; only read when the prompt creates the session. */
  readonly initialWorkspaces?: import("ohbaby-sdk").UiWorkspaceSelection;
  /** Raw base64 bytes the browser read; sent to `/v1/prompts/images`. */
  readonly images?: readonly import("ohbaby-sdk").UiPromptImage[];
  readonly modelEntryId?: string;
  readonly namingSource?: import("ohbaby-sdk").UiPromptNamingSource;
  readonly reasoning?: UiReasoningConfig;
  readonly clientRequestId: string;
  readonly sessionId?: string;
  readonly text: string;
}

export interface SetPermissionRequest {
  readonly sessionId: string;
  readonly context: UiPermissionBinding;
  readonly level?: UiPermissionLevel;
  readonly mode?: UiPermissionMode;
}

export type ExecuteCommandRequest = UiSlashCommandInvocation;
export type CommandOutput = UiSlashCommandOutput;

export type PermissionResponseRequest =
  | UiPermissionResponse
  | {
      readonly response: UiPermissionResponse;
      readonly context: UiPermissionBinding;
    };
