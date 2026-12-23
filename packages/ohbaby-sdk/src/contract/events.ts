import type { FilesSseEvent } from "./files.js";
import type { UiSessionOccupancyUpdatedEvent } from "./session-occupancy.js";
import type { UiShellJobsInvalidatedEvent } from "./shell-job.js";
import type { UiPermissionEvent } from "./permission.js";
import type { UiSubagentConversationEvent } from "./subagent.js";
import type { UiSubagentInstancesInvalidatedEvent } from "./subagent-instance.js";
import type {
  UiSessionRecoveryEvent,
  UiSessionIndexInvalidatedEvent,
  UiModelInvalidatedEvent,
} from "./session-view.js";
export type {
  UiPermissionRequestedEvent,
  UiPermissionResolvedEvent,
  UiPermissionUnavailableEvent,
} from "./permission.js";
import type {
  UiSlashCommandAction,
  UiSlashCommandError,
  UiSlashCommandOutput,
} from "../slash-command/types.js";
import type { UiInteractionRequest } from "./interaction.js";
import type { UiContextWindowUsage } from "./context-window.js";
import type {
  UiMessage,
  UiGoal,
  UiPermissionState,
  UiRun,
  UiRunStatus,
  UiSession,
  UiTodoItem,
  UiSnapshot,
} from "./snapshot.js";
import type { UiPromptSubmission } from "./prompt.js";

export interface UiSnapshotReplacedEvent {
  readonly type: "snapshot.replaced";
  readonly snapshot: UiSnapshot;
  readonly timestamp?: number;
}

export interface UiRuntimeUpdatedEvent {
  readonly type: "runtime.updated";
  /** Root whose status changed. Legacy producers may omit the scope. */
  readonly sessionId?: string | null;
  readonly status: UiRunStatus;
  readonly timestamp?: number;
}

export interface UiPermissionUpdatedEvent {
  readonly type: "permission.updated";
  /** Session whose settings or remembered rules changed. */
  readonly sessionId?: string;
  readonly permission: UiPermissionState;
  readonly previousPermission?: UiPermissionState;
  readonly timestamp?: number;
}

export interface UiSessionUpdatedEvent {
  readonly type: "session.updated";
  readonly session: UiSession;
  readonly timestamp?: number;
}

export interface UiMessageAppendedEvent {
  readonly type: "message.appended";
  readonly sessionId: string;
  readonly message: UiMessage;
  readonly timestamp?: number;
}

export interface UiMessageUpdatedEvent {
  readonly type: "message.updated";
  readonly sessionId: string;
  readonly message: UiMessage;
  readonly timestamp?: number;
}

export interface UiMessagePartDeltaEvent {
  readonly type: "message.part.delta";
  readonly sessionId: string;
  readonly messageId?: string;
  readonly partId?: string;
  readonly delta: string;
  readonly content?: string;
  readonly timestamp?: number;
}

export interface UiMessageReasoningDeltaEvent {
  readonly type: "message.reasoning.delta";
  readonly sessionId: string;
  readonly messageId: string;
  readonly delta: string;
  readonly content: string;
  readonly timestamp?: number;
}

export interface UiMessageReasoningEndEvent {
  readonly type: "message.reasoning.end";
  readonly sessionId: string;
  readonly messageId: string;
  readonly content: string;
  readonly timestamp?: number;
}

export interface UiRunUpdatedEvent {
  readonly type: "run.updated";
  readonly run: UiRun;
  readonly timestamp?: number;
}

export interface UiRunInterruptedEvent {
  readonly type: "run.interrupted";
  readonly sessionId: string;
  readonly runId: string;
  readonly timestamp?: number;
}

export interface UiPromptSubmittedEvent {
  readonly type: "prompt.submitted";
  readonly prompt: UiPromptSubmission;
  readonly timestamp?: number;
}

export interface UiPromptUpdatedEvent {
  readonly type: "prompt.updated";
  readonly prompt: UiPromptSubmission;
  readonly timestamp?: number;
}

export interface UiContextWindowUpdatedEvent {
  readonly type: "context.window.updated";
  readonly usage: UiContextWindowUsage;
  readonly timestamp?: number;
}

export interface UiGoalUpdatedEvent {
  readonly type: "goal.updated";
  readonly sessionId: string;
  readonly goal: UiGoal | null;
  readonly timestamp?: number;
}

export interface UiTodoUpdatedEvent {
  readonly type: "todo.updated";
  readonly sessionId: string;
  readonly todos: readonly UiTodoItem[];
  readonly visible: boolean;
  readonly timestamp?: number;
}

export interface UiNotice {
  /** Present when only clients viewing this session should receive the notice. */
  readonly sessionId?: string;
  readonly id: string;
  readonly key?: string;
  readonly level: "info" | "warning" | "error";
  readonly title: string;
  readonly message: string;
  readonly source?: string;
  readonly createdAt: string;
}

export interface UiNoticeEmittedEvent {
  readonly type: "notice.emitted";
  readonly notice: UiNotice;
  readonly timestamp?: number;
}

export interface UiCommandStartedEvent {
  readonly type: "command.started";
  readonly command: {
    readonly commandRunId: string;
    readonly clientInvocationId: string;
    readonly commandId: string;
    readonly path: readonly string[];
    readonly surface: string;
    readonly sessionId?: string;
  };
  readonly timestamp: number;
}

export interface UiCommandResultDeliveredEvent {
  readonly type: "command.result.delivered";
  readonly commandRunId: string;
  readonly clientInvocationId: string;
  readonly output?: UiSlashCommandOutput;
  readonly action?: UiSlashCommandAction;
  readonly timestamp: number;
}

export interface UiCommandFailedEvent {
  readonly type: "command.failed";
  readonly commandRunId: string;
  readonly clientInvocationId: string;
  readonly error: UiSlashCommandError;
  readonly timestamp: number;
}

export interface UiCommandCatalogUpdatedEvent {
  readonly type: "command.catalog.updated";
  readonly version: string;
  readonly reason?: string;
  readonly timestamp: number;
}

export interface UiInteractionRequestedEvent {
  readonly type: "interaction.requested";
  readonly request: UiInteractionRequest;
  readonly timestamp: number;
}

export interface UiInteractionResolvedEvent {
  readonly type: "interaction.resolved";
  readonly interactionId: string;
  readonly commandRunId: string;
  readonly clientInvocationId?: string;
  readonly status: "accepted" | "cancelled";
  readonly timestamp: number;
}

/** Local transport notification; never a business revision or a snapshot replacement. */
export interface UiSessionResyncRequiredEvent {
  readonly type: "session.resync-required";
  readonly runtimeEpoch: string;
  readonly sessionId: string | null;
  readonly bindingGeneration?: number;
  readonly connectionGeneration?: number;
  readonly disconnected?: boolean;
  readonly unsupported?: boolean;
}

export interface UiSettingsChangedEvent {
  readonly type: "settings.changed";
  readonly domains: readonly (
    | "model"
    | "env"
    | "search"
    | "history"
    | "mcp"
    | "agents"
    | "skills"
  )[];
}

export type UiEvent =
  | FilesSseEvent
  | UiShellJobsInvalidatedEvent
  | UiSubagentInstancesInvalidatedEvent
  | UiSettingsChangedEvent
  | UiSubagentConversationEvent
  | UiSessionResyncRequiredEvent
  | UiSessionOccupancyUpdatedEvent
  | UiSessionRecoveryEvent
  | UiSessionIndexInvalidatedEvent
  | UiModelInvalidatedEvent
  | UiSnapshotReplacedEvent
  | UiRuntimeUpdatedEvent
  | UiPermissionUpdatedEvent
  | UiSessionUpdatedEvent
  | UiMessageAppendedEvent
  | UiMessageUpdatedEvent
  | UiMessagePartDeltaEvent
  | UiMessageReasoningDeltaEvent
  | UiMessageReasoningEndEvent
  | UiRunUpdatedEvent
  | UiRunInterruptedEvent
  | UiPromptSubmittedEvent
  | UiPromptUpdatedEvent
  | UiContextWindowUpdatedEvent
  | UiGoalUpdatedEvent
  | UiTodoUpdatedEvent
  | UiPermissionEvent
  | UiNoticeEmittedEvent
  | UiCommandStartedEvent
  | UiCommandResultDeliveredEvent
  | UiCommandFailedEvent
  | UiCommandCatalogUpdatedEvent
  | UiInteractionRequestedEvent
  | UiInteractionResolvedEvent;
