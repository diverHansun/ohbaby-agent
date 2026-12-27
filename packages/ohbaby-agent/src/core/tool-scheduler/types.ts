import type { SessionMediaRef } from "../message/types.js";
import type { FileVersion } from "../../tools/utils/file-versions.js";
import type { SessionConfigScope } from "../../config/session-scope.js";
import type { ToolCleanupState } from "./run-cleanup.js";
import type { ShellAnalysisResult } from "../../shell/analysis/types.js";
import type { ShellExecutionBinding } from "../../shell/execution.js";
import type { ResourceAccess, ResourceLease } from "./resources.js";
import type { BusInstance } from "../../bus/index.js";
import type {
  PermissionDecision,
  PermissionStateStore,
  PermissionSource,
  Level,
} from "../../permission/index.js";
import type {
  ToolExecutionEnvironment,
  BoundedRead,
} from "../../execution/types.js";
export type {
  ToolCommandContext,
  ToolCommandContextOptions,
  ToolExecutionEnvironment,
} from "../../execution/types.js";

export type ToolCategory =
  | "readonly"
  | "write"
  | "dangerous"
  | "network"
  | "internal-state"
  | "skill"
  | "subagent"
  | "subagent-control";

export type ToolSource = "builtin" | "module" | "skill" | "mcp";

export type ToolCallStatus =
  | "pending"
  | "checking_permission"
  | "awaiting_approval"
  | "queued"
  | "executing"
  | "success"
  | "error"
  | "rejected"
  | "cancelled";

export type FinalToolCallStatus =
  | "success"
  | "error"
  | "rejected"
  | "cancelled";

export type ToolCallErrorType =
  | "ToolNotFoundError"
  | "PermissionDeniedError"
  | "PermissionRejectedError"
  | "ExecutionError"
  | "TimeoutError"
  | "CancelledError"
  | "ValidationError";

export interface ToolCallError {
  readonly type: ToolCallErrorType;
  readonly message: string;
  readonly details?: unknown;
}

export interface FileHistoryRecorder {
  /** Called after version checks, under the same lock as the write and commit. */
  prepare(input: {
    owner: ToolExecutionOwner | undefined;
    path: string;
    version: FileVersion | undefined;
    original?: Buffer | string;
    readBounded: (input: Omit<BoundedRead, "signal">) => Promise<Uint8Array>;
  }): Promise<{
    commit(written: string): Promise<void>;
    discard(): Promise<void>;
  }>;
}

export interface ToolExecutionContext {
  /** Root session level frozen for this invocation by the scheduler. */
  readonly permissionLevel?: Level;
  readonly fileHistory?: FileHistoryRecorder;
  /** Host decision for this invocation only. */
  readonly spillExempt?: boolean;
  /** A grep admitted for one file must never traverse a directory. */
  readonly singleFileSearch?: boolean;
  readonly mediaCapabilities?: import("ohbaby-llm").MediaCapabilities;
  readonly mediaProtocol?: import("ohbaby-llm").InterfaceProviderKind;
  /** Available to registered Bash after the role's task controls are resolved. */
  readonly canManageBackgroundShellJobs?: boolean;
  /** Registered Bash calls this when the job belongs to the background registry. */
  readonly detachCleanupOwnership?: () => void;
  /** Registered Bash can expose its bounded foreground preview before it settles. */
  readonly onForeground?: (
    read: () => Pick<ToolExecutionResult, "output" | "metadata"> | undefined,
  ) => void;
  readonly subscribeSteer?: (wake: () => void) => Promise<() => void>;
  readonly shellExecution?: ShellExecutionBinding;
  /** Trusted tool cleanup owner reports process lifetime independently of its result. */
  readonly reportCleanup?: (state: ToolCleanupState) => void;
  /** Delivery/disposal errors do not change the process cleanup state. */
  readonly reportCleanupError?: (error: unknown) => void;
  readonly resourceLease?: ResourceLease;
  readonly owner?: ToolExecutionOwner;
  /** Actual execution identity; absent only for standalone noninteractive calls. */
  readonly runId?: string;
  readonly configScope?: SessionConfigScope;
  readonly signal: AbortSignal;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly messageId: string;
  readonly callId: string;
  readonly environment?: ToolExecutionEnvironment;
}

export interface ToolExecutionResult {
  readonly media?: readonly SessionMediaRef[];
  /** Actual invocation outcome supplied by a tool that owns its terminal lifecycle. */
  readonly executionOutcome?: ToolExecutionObservation["outcome"];
  readonly output?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
  readonly source: ToolSource;
  readonly category?: ToolCategory;
  readonly timeoutOwner?: "scheduler" | "tool";
  readonly requireExplicitApproval?: boolean;
  /** MCP-local trust metadata used when normalizing MCP tool safety defaults. */
  readonly isTrusted?: boolean;
  readonly mcpServer?: string;
  readonly mcpToolName?: string;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
  };
  execute(
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> | ToolExecutionResult;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly category: ToolCategory;
  readonly source: ToolSource;
}

export interface ToolResolutionScope {
  readonly runId?: string;
  readonly sessionId?: string;
  readonly contextScopeId?: string;
  readonly configScope?: SessionConfigScope;
}

export interface ToolCallRequest {
  readonly mediaCapabilities?: import("ohbaby-llm").MediaCapabilities;
  readonly mediaProtocol?: import("ohbaby-llm").InterfaceProviderKind;
  readonly parseError?: string;
  readonly rawArgumentsExcerpt?: string;
  /** Actual execution identity; absent only for standalone noninteractive calls. */
  readonly runId?: string;
  readonly configScope?: SessionConfigScope;
  readonly callId: string;
  readonly toolName: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly messageId: string;
  readonly agentName?: string;
  readonly isSubagent?: boolean;
  readonly environment?: ToolExecutionEnvironment;
  readonly signal?: AbortSignal;
}

export interface ToolExecutionObservation {
  readonly review?: import("ohbaby-sdk").UiToolExecution["review"];
  readonly endTimeSource?: "recovery";
  readonly runId?: string;
  readonly phase:
    | "preparing"
    | "awaiting-approval"
    | "waiting-predecessor"
    | "queued"
    | "executing"
    | "ended";
  readonly phaseStartedAt: number;
  readonly createdAt: number;
  readonly executionStartedAt?: number;
  readonly endedAt?: number;
  readonly waitReason?: AdmissionWaitReason;
  /** Only necessary earlier calls in this batch; unknown plans are not approval facts. */
  readonly blockingCallIds?: readonly string[];
  readonly predecessorsKnown?: boolean;
  readonly outcome?:
    | "success"
    | "error"
    | "rejected"
    | "cancelled"
    | "timed-out";
  readonly cleanup?: ToolCleanupState;
}

export interface BatchToolCallObserver {
  /** Outlives batch completion for the original turn's cleanup owner. */
  onDeliveryError?(
    request: ToolCallRequest,
    error: Error,
    state: ToolExecutionObservation,
  ): void;
  onCallState(
    request: ToolCallRequest,
    state: ToolExecutionObservation,
  ): Promise<void>;
  onCallSettled(
    request: ToolCallRequest,
    index: number,
    result: ToolCallResult,
  ): Promise<void>;
}

export interface BatchToolCallRequest {
  readonly observer?: BatchToolCallObserver;
  readonly calls: readonly ToolCallRequest[];
}

export interface ToolCallResult {
  readonly media?: readonly SessionMediaRef[];
  readonly executionOutcome?: ToolExecutionObservation["outcome"];
  readonly callId: string;
  readonly status: FinalToolCallStatus;
  readonly output?: string;
  readonly metadata?: Record<string, unknown>;
  readonly error?: ToolCallError;
  readonly duration?: number;
  readonly execution?: ToolExecutionObservation;
}

export interface ToolCall {
  /** Actual execution identity; absent only for standalone noninteractive calls. */
  readonly runId?: string;
  readonly callId: string;
  readonly toolName: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly messageId: string;
  readonly category: ToolCategory;
  status: ToolCallStatus;
  readonly createdAt: number;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  result?: ToolCallResult;
  error?: ToolCallError;
}

export type PermissionResponse = "once" | "always" | "reject" | "cancel";

export interface PermissionPort {
  resolveSource?(input: {
    sessionId: string;
    runId?: string;
    contextScopeId?: string;
    signal?: AbortSignal;
  }): Promise<PermissionSource | undefined>;
  readonly state?: PermissionStateStore;
  ask(input: {
    readonly admission?: import("../../permission/evaluator.js").PolicyAdmission;
    readonly fsId?: string;
    readonly assertTarget?: () => void;
    readonly revalidate?: () => Promise<boolean>;
    readonly deferGrant?: (save: () => void) => void;
    readonly grantKey?: string;
    readonly explicitApproval?: boolean;
    readonly displayCommand?: string;
    readonly shellAnalysis?: ShellAnalysisResult;
    readonly runId: string;
    readonly contextScopeId?: string;
    readonly signal: AbortSignal;
    readonly sessionId: string;
    readonly messageId: string;
    readonly callId: string;
    readonly toolName: string;
    readonly category: ToolCategory;
    readonly params: Record<string, unknown>;
    readonly metadata?: Record<string, unknown>;
    readonly reason?: string;
    readonly rememberable?: boolean;
  }): PermissionResponse | Promise<PermissionResponse>;
}

export type AgentToolConfig =
  | Record<string, boolean>
  | {
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
    };

export interface AgentToolConfigProvider {
  getAgentConfig(
    agentName?: string,
    scope?: ToolResolutionScope,
  ):
    | { readonly tools?: AgentToolConfig }
    | Promise<{ readonly tools?: AgentToolConfig }>;
}

export interface ConcurrencyConfig {
  /** Maximum ordinary executions per session, across all batches and categories. */
  readonly maxConcurrency?: number;
  /** Legacy name for ordinary capacity; used when maxConcurrency is absent. */
  readonly maxReadConcurrency?: number;
}

export interface TimeoutPolicy {
  readonly defaultTimeout: number;
  readonly byTool?: Readonly<Record<string, number>>;
}

export type TimeoutConfig = TimeoutPolicy;

export interface ToolSchedulerConfig {
  readonly concurrency: ConcurrencyConfig;
  readonly timeout: TimeoutConfig;
}

export interface ToolRegistry {
  register(tool: Tool): void;
  unregister(toolName: string): void;
  registerCategory(toolName: string, category: ToolCategory): void;
  get(toolName: string): Tool | undefined;
  getCategory(toolName: string): ToolCategory | undefined;
  getAvailableTools(input: {
    readonly tools?: Record<string, boolean>;
    readonly isSubagent?: boolean;
  }): ToolDefinition[];
  list(): ToolDefinition[];
}

export interface ToolScheduler {
  register(tool: Tool): void;
  unregister(toolName: string): void;
  registerCategory(toolName: string, category: ToolCategory): void;
  get(toolName: string): Tool | undefined;
  getCategory(toolName: string): ToolCategory | undefined;
  getAvailableTools(input?: {
    readonly hasExecutionTargets?: boolean;
    readonly agentName?: string;
    readonly isSubagent?: boolean;
    readonly runId?: string;
    readonly sessionId?: string;
    readonly contextScopeId?: string;
    readonly configScope?: SessionConfigScope;
  }): Promise<ToolDefinition[]>;
  execute(request: ToolCallRequest): Promise<ToolCallResult>;
  executeBatch(request: BatchToolCallRequest): Promise<ToolCallResult[]>;
  cancel(callId: string): boolean;
  cancelAll(): void;
  getStatus(callId: string): ToolCallStatus | null;
  getPendingCalls(): ToolCall[];
  /** Includes raw operations that already returned a logical cancelled result. */
  getRunCleanup(runId?: string): import("./run-cleanup.js").RunCleanupSnapshot;
}

export interface ToolExecutionOwner {
  readonly goalId?: string | null;
  readonly workspaceKey?: string;
  readonly sessionId: string;
  readonly runId?: string;
  /** Root task identity, resolved from the invoking run rather than the reusable scope. */
  readonly rootRunId?: string;
  /** Present for a tool invoked by a particular subagent delegation. */
  readonly executionId?: string;
  readonly messageId: string;
  readonly callId: string;
  readonly contextScopeId?: string;
  readonly scopeKey?: string;
  readonly rootSessionId?: string;
  readonly runtimeGeneration?: string;
}
export type AdmissionWaitReason =
  | "capacity"
  | "predecessor"
  | "resource"
  | "source-cleanup";
export interface ToolExecutionFact {
  readonly blockingCallIds?: readonly string[];
  readonly predecessorsKnown?: boolean;
  readonly owner: ToolExecutionOwner;
  readonly phase: "waiting" | "started" | "settled" | "cleanup";
  readonly timestamp: number;
  readonly reason?: AdmissionWaitReason;
  readonly resources?: readonly ResourceAccess[];
  readonly cleanup?: ToolCleanupState;
  readonly outcome?: ToolCallResult;
}
export interface ToolSchedulerOptions {
  readonly fileHistory?: FileHistoryRecorder;
  /** Refresh persisted unconfirmed source responsibility before file-sensitive admission. */
  readonly refreshSourceCleanup?: (owner: ToolExecutionOwner) => void;
  readonly subscribeRunSteer?: (
    runId: string,
    wake: () => void,
    signal: AbortSignal,
  ) => Promise<() => void>;
  readonly resolveOwner?: (
    request: ToolCallRequest,
  ) => ToolExecutionOwner | Promise<ToolExecutionOwner>;
  /** Awaitable delivery hook; admission and cancellation do not wait for persistence. */
  readonly onExecutionFact?: (fact: ToolExecutionFact) => void | Promise<void>;
  readonly onExecutionFactError?: (
    error: unknown,
    fact: ToolExecutionFact,
  ) => void;
  readonly cleanupObservationMs?: number;

  readonly bus: BusInstance;
  readonly policyLevel?: Level;
  readonly review?: import("../../permission/evaluator.js").ReviewHook;
  readonly permissionState?: PermissionStateStore;
  readonly permission?: PermissionPort;
  readonly agentTools?: AgentToolConfigProvider;
  readonly resolveScopedTool?: (
    toolName: string,
    scope?: ToolResolutionScope,
  ) => Tool | undefined;
  readonly listScopedTools?: (scope?: ToolResolutionScope) => readonly Tool[];
  readonly config?: Partial<{
    readonly concurrency: Partial<ConcurrencyConfig>;
    readonly timeout: Partial<TimeoutConfig>;
  }>;
  readonly accessGuard?: (input: {
    readonly request: ToolCallRequest;
    readonly tool: Tool;
  }) => string | undefined | Promise<string | undefined>;
  readonly now?: () => number;
}

export type { PermissionDecision };
