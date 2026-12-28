import type { SessionConfigScope } from "../../config/session-scope.js";
import type {
  ShutdownOptions,
  CleanupTaskResult,
} from "../../runtime/shutdown.js";
import type { ReasoningConfig } from "ohbaby-llm";
import type { UiEvent } from "ohbaby-sdk";
import type {
  CommandMcpServerSummary,
  CommandToolSummary,
} from "../../commands/index.js";
import type {
  CompactResult,
  ContextUsage,
  ContextOccupancyComposition,
} from "../../core/context/index.js";
import type { ToolSchedulerInstance } from "../../core/tool-scheduler/index.js";
import type {
  AgentManager,
  AgentSessionStartResult,
  StartSessionParams,
} from "../../agents/index.js";
import type { GoalService } from "../../goals/index.js";
import type { TodoService, TodoWorkScopeRegistry } from "../../tools/todo.js";
import type { RunLedger } from "../../runtime/run-ledger/index.js";
import type { RunManager } from "../../runtime/run-manager/index.js";
import type { StreamBridge } from "../../runtime/stream-bridge/index.js";
import type { RuntimeExitWork } from "../ui-inprocess/exit-items.js";

export type PublishUiEvent = (event: UiEvent) => void;

export interface UiRuntimeComposition {
  listSubagentState(
    parentSessionId: string,
  ): Promise<import("../../agents/subagents/types.js").SubagentStatusResult>;
  stopSubagent(
    input: import("../../agents/subagents/types.js").SubagentStopInput,
  ): Promise<import("../../agents/subagents/types.js").SubagentStopResult>;
  getSubagentExecutionBudget(
    executionId: string,
  ):
    | import("../../agents/subagents/execution-budget.js").ExecutionBudgetSnapshot
    | undefined;
  readonly agentManager: AgentManager;
  readonly goals: GoalService;
  readonly todos: TodoService;
  readonly todoWorkScopes: TodoWorkScopeRegistry;
  readonly runLedger: RunLedger;
  readonly runManager: RunManager;
  readonly streamBridge: StreamBridge;
  readonly toolScheduler: ToolSchedulerInstance;
  reserveRunId(runId?: string): string;
  startSession(input: StartSessionParams): Promise<AgentSessionStartResult>;
  rewindFileAccess(
    sessionId: string,
    workdir: string,
    path: string,
  ): Promise<"inside" | "outside" | "denied">;
  setSessionWorkdir(sessionId: string, workdir: string): Promise<void>;
  ensureSessionRecord(input: {
    readonly agentName: string;
    readonly id: string;
    readonly projectRoot: string;
    readonly title: string;
  }): Promise<void>;
  compactSession(input: {
    readonly instructions?: string;
    readonly workdir?: string;
    readonly signal?: AbortSignal;
    readonly reasoning?: ReasoningConfig;
    readonly force?: boolean;
    readonly projectRoot: string;
    readonly sessionId: string;
  }): Promise<CompactResult>;
  getContextUsage(input: {
    readonly reasoning?: ReasoningConfig;
    readonly workdir?: string;
    readonly runModel?: import("../../core/run-model.js").RunModel;
    readonly projectRoot: string;
    readonly sessionId: string;
  }): Promise<
    ContextUsage & { readonly composition?: ContextOccupancyComposition }
  >;
  listMcpServerSummaries(input?: {
    readonly configScope?: SessionConfigScope;
  }): Promise<readonly CommandMcpServerSummary[]>;
  listToolSummaries(input?: {
    readonly agentName?: string;
    readonly sessionId?: string;
    readonly configScope?: SessionConfigScope;
  }): Promise<readonly CommandToolSummary[]>;
  getAgentManager?(configScope?: SessionConfigScope): AgentManager;
  interruptRunTree(runId: string, reason?: string): Promise<void>;
  interruptSubagentsByRootRun(
    rootRunId: string,
    reason?: string,
  ): Promise<void>;
  resetRewoundSessionState(sessionId: string): void;
  stopRewoundRunWork(rootRunId: string): Promise<void>;
  preflightShellRuns?(runIds: readonly string[]): Promise<readonly string[]>;
  markRewoundShellRuns?(runIds: readonly string[]): void;
  shellJobCurrent?(
    row: import("../../shell-jobs/store.js").ShellJobRecord,
  ): ReturnType<
    import("../../shell-jobs/registry.js").ShellJobRegistry["getCurrentRecord"]
  >;
  refreshShellRoot?(rootSessionId: string): Promise<void>;
  shellJobManagement?(
    row: import("../../shell-jobs/store.js").ShellJobRecord,
  ): Promise<{ managedByCurrentBackend: boolean; canStop: boolean }>;
  stopShellJob?(
    rootSessionId: string,
    jobId: string,
    beforeAccept?: () => void,
  ): Promise<{ outcome: "accepted" | "already-terminal" }>;
  abandonShellJob?(
    rootSessionId: string,
    jobId: string,
    confirm: boolean,
    beforeAccept?: () => void,
  ): Promise<import("../../shell-jobs/store.js").ShellJobRecord>;
  preflightShellSessions?(sessionIds: readonly string[]): Promise<void>;
  stopShellSessions?(sessionIds: readonly string[]): Promise<void>;
  getActivityReasons(): readonly string[];
  getExitWork(): RuntimeExitWork;
  closeAdmission?(): void;
  dispose(options?: ShutdownOptions): Promise<CleanupTaskResult>;
}
