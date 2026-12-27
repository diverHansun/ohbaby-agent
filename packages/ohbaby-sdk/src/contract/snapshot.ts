import type {
  UiModelRequest,
  UiModelActivity,
  UiToolExecution,
} from "./execution.js";
import type { UiReasoningConfig } from "./connect-model.js";
import type { UiContextWindowUsage } from "./context-window.js";
import type { UiPromptError, UiPromptSubmission } from "./prompt.js";

export type UiRunStatus =
  | { readonly kind: "idle" }
  | {
      readonly kind: "running";
      readonly runId: string;
      readonly title?: string;
    }
  | { readonly kind: "waiting-for-permission"; readonly requestId: string }
  | {
      readonly code?: string;
      readonly kind: "error";
      readonly message: string;
      readonly recoverable: boolean;
    };

export type UiPermissionMode = "plan" | "auto";

export type UiPermissionLevel = "default" | "auto-review" | "full-access";

export type UiPermissionRuleDecision = "allow" | "deny";

export type UiPermissionRuleScope = "session";

export interface UiPermissionRule {
  readonly tool: string;
  readonly pattern?: string;
  readonly decision: UiPermissionRuleDecision;
  readonly scope: UiPermissionRuleScope;
  readonly reason?: string;
}

export interface UiSessionPermissionRules {
  readonly sessionId: string;
  readonly rules: readonly UiPermissionRule[];
}

export interface UiPermissionState {
  readonly mode: UiPermissionMode;
  readonly level: UiPermissionLevel;
  readonly sessionRules: readonly UiSessionPermissionRules[];
}

export interface UiSnapshot {
  readonly serverNow?: number;
  readonly sessions: readonly UiSession[];
  readonly activeSessionId: string | null;
  readonly runs: readonly UiRun[];
  readonly permissions: readonly UiPermissionRequest[];
  readonly status: UiRunStatus;
  readonly permission?: UiPermissionState;
  readonly contextWindowUsages?: readonly UiContextWindowUsage[];
  readonly goals?: readonly UiSessionGoal[];
  readonly prompts?: readonly UiPromptSubmission[];
  readonly todos?: readonly UiSessionTodoList[];
}

export type UiTodoStatus = "pending" | "in_progress" | "completed";

export interface UiTodoItem {
  readonly content: string;
  readonly status: UiTodoStatus;
}

export interface UiSessionTodoList {
  readonly sessionId: string;
  readonly todos: readonly UiTodoItem[];
  readonly visible: boolean;
}

export type UiGoalStatus = "active" | "paused" | "blocked";

export interface UiGoal {
  readonly turnsUsed: number;
  readonly wallClockMs: number;
  readonly turnBudget?: number;
  readonly status: UiGoalStatus;
  readonly objective: string;
  readonly pauseReason?: string;
}

export interface UiSessionGoal {
  readonly sessionId: string;
  readonly goal: UiGoal;
}

export interface UiUnconsumedSteer {
  readonly inputId: string;
  readonly promptId: string;
  readonly messageId: string;
  readonly text: string;
  readonly state: "unconsumed" | "unconfirmed";
}

export interface UiSession {
  readonly remoteWorkspace?: import("./ssh.js").UiRemoteWorkspace;
  readonly rewindRevision?: number;
  readonly undoRewindRevision?: number;
  readonly undoRewindRunId?: string;
  readonly executionMode?: UiPermissionMode;
  readonly permissionLevel?: UiPermissionLevel;
  /** Explicit project binding. A working directory alone does not imply one. */
  readonly workspaceDirectory?: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly isSideChat?: boolean;
  readonly modelEntryId?: string;
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly reasoning?: UiReasoningConfig;
  readonly id: string;
  readonly title: string;
  readonly workingDirectory?: string;
  readonly messages: readonly UiMessage[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UiRun {
  readonly error?: UiPromptError;
  /** Event that started this run. A child result may arrive during any run. */
  readonly trigger?: "user" | "goal" | "subagent" | "background-task";
  /** Ledger result once the run has ended, independent of the session's idle status. */
  readonly outcome?: "succeeded" | "failed" | "cancelled" | "interrupted";
  readonly inputsCloseReason?: string;
  readonly endedAt?: string;
  readonly endTimeSource?: "recovery";
  readonly modelActivity?: UiModelActivity;
  readonly id: string;
  readonly sessionId: string;
  readonly status: UiRunStatus;
  readonly startedAt: string;
  readonly terminalReason?: string;
  readonly updatedAt: string;
}

export interface UiMessage {
  /** Accepted steer displayed after positioned history until its first request. */
  readonly deliveryPending?: boolean;
  /** Preserves runtime provenance independently of the presentation role. */
  readonly runtimeInputKind?:
    | "user-steer"
    | "background-task-result"
    | "subagent-result"
    | "subagent-status"
    | "subagent-message";
  readonly modelRequests?: readonly UiModelRequest[];
  readonly runId?: string;
  readonly id: string;
  readonly role: "user" | "assistant" | "system" | "tool";
  readonly parts: readonly UiMessagePart[];
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly completedAt?: string;
  readonly status?: "streaming" | "completed" | "error";
  readonly finishReason?: string;
  /** The model will resume this truncated step in a subsequent request. */
  readonly outputLimit?: "text" | "tool_calls" | "no_text";
  /** This step called tools the transcript does not show, such as todo_read. */
  readonly hiddenToolCalls?: true;
}

export type UiMessagePart = {
  readonly id?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly endReason?: "normal" | "interrupted" | "failed";
  readonly saveState?: "pending" | "saved" | "failed";
} & (
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly name: string;
      readonly mimeType: string;
      readonly imageId: string;
    }
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "tool-call"; readonly call: UiToolCall }
  | { readonly type: "tool-result"; readonly result: UiToolResult }
);

export interface UiToolCall {
  readonly execution?: UiToolExecution;
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly status: "pending" | "running" | "completed" | "failed";
}

export type UiToolResultDetails =
  | {
      readonly kind: "mutation";
      readonly diff?: string;
      readonly diffOmissionReason?: string;
      readonly created?: boolean;
      readonly dryRun?: boolean;
    }
  | {
      readonly kind: "search";
      readonly unit: "files" | "matches";
      readonly count?: number;
      readonly scanComplete?: boolean;
      readonly displayLimited?: boolean;
    }
  | {
      readonly kind: "read";
      readonly startLine?: number;
      readonly shownLineCount?: number;
      readonly hasMore?: boolean;
    }
  | {
      readonly kind: "bash";
      readonly mode?: "foreground" | "background";
      readonly exitCode?: number;
      readonly jobId?: string;
      readonly status?:
        | "running"
        | "completed"
        | "failed"
        | "timed_out"
        | "cancelled"
        | "lost";
      readonly stopReason?: string;
      readonly cleanup?: "in-progress" | "confirmed" | "unconfirmed";
      readonly outputTruncated?: boolean;
    };

export interface UiToolResult {
  /** The host verified the first line of error for collapsed display. */
  readonly hasErrorSummary?: true;
  readonly sshCode?: "DISCONNECTED" | "PASSWORD_REQUIRED" | "PASSWORD_REJECTED";
  readonly details?: UiToolResultDetails;
  /** Absent in legacy results; false means the source did not save output. */
  readonly outputAvailable?: boolean;
  readonly execution?: UiToolExecution;
  readonly callId: string;
  readonly output: string;
  readonly error?: string;
}

export interface UiPermissionRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly messageId: string;
  readonly rootSessionId: string;
  readonly createdAt: number;
  readonly contextScopeId?: string;
  readonly sourceLabel?: string;
  readonly runId: string;
  readonly title: string;
  readonly description: string;
  /** The shell command exactly as it will run, when the request is for bash. */
  readonly command?: string;
  /** What the command does, in the agent's words (bash's description param). */
  readonly commandDescription?: string;
  readonly choices: readonly UiPermissionChoice[];
}

// New projections use these ordered choices. The open choice type below
// keeps previously serialized labels and IDs readable.
const once = Object.freeze({
  id: "allow_once",
  label: "Allow once",
  intent: "allow",
} as const);
const always = Object.freeze({
  id: "allow_always",
  label: "Always allow",
  intent: "allow",
} as const);
const reject = Object.freeze({
  id: "reject",
  label: "Reject",
  intent: "deny",
} as const);
export const UI_PERMISSION_CHOICES = Object.freeze({
  once: Object.freeze([once, reject] as const),
  rememberable: Object.freeze([once, always, reject] as const),
});

export interface UiPermissionChoice {
  readonly id: string;
  readonly label: string;
  readonly intent: "allow" | "deny";
}

export interface UiPermissionResponse {
  readonly choiceId: string;
  readonly remember?: boolean;
}
