import type { ExecutionCapabilities } from "../../execution/index.js";
import type { SessionConfigScope } from "../../config/session-scope.js";
import type { RunModel } from "../../core/run-model.js";
import type { ReasoningConfig } from "ohbaby-llm";
import type { ReasoningIntent } from "ohbaby-llm";
import type {
  LifecycleEvent,
  LifecycleResult,
  LifecycleSessionParams,
  StepUsageObservation,
} from "../../core/lifecycle/index.js";
import type {
  SessionEnvironment,
  SandboxManagerPort,
} from "../../sandbox/index.js";
import type {
  RunLedger,
  RunStatus,
  TriggerSource,
} from "../run-ledger/index.js";
import type { UiPromptError } from "ohbaby-sdk";
import type { StreamBridge } from "../stream-bridge/index.js";

export type MultitaskStrategy = "reject" | "queue" | "interrupt-current";
export type DisconnectMode = "continue" | "pause";
export type TerminalRunStatus = Exclude<RunStatus, "pending" | "running">;

export interface RunDefaults {
  readonly permissionProfileId: string;
  readonly multitaskStrategy: MultitaskStrategy;
  readonly disconnectMode: DisconnectMode;
}

export interface RunDefaultsPolicy {
  readonly defaults: Readonly<Record<TriggerSource, RunDefaults>>;
}

export interface CreateRunOptions {
  /** Called synchronously once input admission is durable and preparation passed. */
  readonly onInputReady?: () => void | Promise<void>;
  readonly runModel: RunModel;
  readonly promptCacheSessionId?: string;
  readonly preparationSignal?: AbortSignal;
  readonly reasoning?: ReasoningConfig | ReasoningIntent;
  readonly runId?: string;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly agentInstanceId?: string;
  readonly contextScopeId?: string;
  readonly triggerSource: TriggerSource;
  readonly explicit?: Partial<RunDefaults>;
  readonly agent?: string;
  readonly isSubagent?: boolean;
  readonly initiatingUserMessageId?: string;
  readonly parentMessageId?: string;
  readonly maxSteps?: number;
  readonly directory: string;
  readonly executionId?: string;
  readonly scratchIsWorkingDirectory?: boolean;
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly modelId: string;
  readonly tools?: LifecycleSessionParams["tools"];
}

export type RunDirectories = Pick<
  CreateRunOptions,
  "directory" | "projectRoot" | "scratchIsWorkingDirectory"
>;

export interface RunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly triggerSource: TriggerSource;
  readonly status: RunStatus;
  readonly permissionProfileId: string;
  readonly multitaskStrategy: MultitaskStrategy;
  readonly disconnectMode: DisconnectMode;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly error?: string;
  readonly errorData?: UiPromptError;
  readonly terminalReason?: LifecycleResult["terminalReason"];
}

export interface RunCompletion {
  readonly status: TerminalRunStatus;
  readonly finalResponse?: string;
  readonly partialResponse?: string;
  readonly error?: string;
  readonly errorData?: UiPromptError;
  readonly terminalReason?: LifecycleResult["terminalReason"];
  readonly usage?: LifecycleResult["usage"];
}

export interface RunStepUsageObservation extends StepUsageObservation {
  readonly runId: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly isSubagent?: boolean;
}

export type RunStepUsageObserver = (
  observation: RunStepUsageObservation,
) => void;

export type { SessionEnvironment };
export type SandboxManager = SandboxManagerPort;

/** Injected backends may be incomplete at runtime. */
export interface PartialExecutionCapabilities {
  fs?: Partial<ExecutionCapabilities["fs"]>;
  search?: Partial<ExecutionCapabilities["search"]>;
  process?: Partial<ExecutionCapabilities["process"]>;
}

export interface RunContext {
  readonly runModel: RunModel;
  readonly promptCacheSessionId?: string;
  readonly reasoning?: ReasoningIntent;
  readonly runId: string;
  readonly sessionId: string;
  readonly agentInstanceId?: string;
  readonly contextScopeId?: string;
  readonly triggerSource: TriggerSource;
  readonly permissionProfileId: string;
  readonly environment: SessionEnvironment;
  readonly abortSignal: AbortSignal;
  readonly agent?: string;
  readonly isSubagent?: boolean;
  readonly initiatingUserMessageId?: string;
  readonly parentMessageId?: string;
  readonly maxSteps?: number;
  readonly directory: string;
  readonly executionId?: string;
  readonly scratchIsWorkingDirectory?: boolean;
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly modelId: string;
  readonly tools?: LifecycleSessionParams["tools"];
}

export interface RunHookContext {
  readonly run: RunRecord;
  readonly runId: string;
  readonly sessionId: string;
  readonly triggerSource: TriggerSource;
  readonly permissionProfileId?: string;
  readonly environment?: SessionEnvironment;
  readonly status?: RunStatus;
  readonly result?: LifecycleResult;
  readonly error?: unknown;
}

export interface HookExecutor {
  execute(
    point: "pre-run" | "post-run",
    context: RunHookContext,
  ): Promise<void>;
}

export interface RunLifecycle {
  run(
    params: LifecycleSessionParams,
  ): AsyncGenerator<LifecycleEvent, LifecycleResult, void>;
}

export interface RunManagerDeps {
  readonly execution?: ExecutionCapabilities;
  readonly bindTargets?: (
    sessionId: string,
  ) => Promise<import("../../execution/types.js").ExecutionTargets | undefined>;
  readonly bindWorkspaces?: (
    sessionId: string,
    scratchDirectory?: string,
  ) => Promise<NonNullable<ExecutionCapabilities["workspaces"]>>;
  /** Persist task-tree and model history facts after main logic has settled. */
  readonly beforeFinalize?: (
    runId: string,
    outcome: RunWorkerResult,
  ) => Promise<void>;
  readonly currentRunInputs?: {
    close(runId: string, reason: string): Promise<void>;
  };
  readonly restoreSkillTrust?: (
    environment: SessionEnvironment,
    configScope?: SessionConfigScope,
  ) => Promise<void>;
  readonly createCurrentRunInputPort?: (
    identity: RunContext,
  ) => LifecycleSessionParams["currentRunInputs"];

  readonly revokePermissionsForRun?: (runId: string, reason: string) => void;
  readonly lifecycle: RunLifecycle;
  readonly runLedger: RunLedger;
  readonly streamBridge: StreamBridge;
  readonly hookExecutor?: HookExecutor;
  readonly sandboxManager: SandboxManager;
  readonly policy: RunDefaultsPolicy;
  readonly now?: () => number;
  readonly createRunId?: () => string;
  readonly onStepUsage?: RunStepUsageObserver;
}

export interface RunWorkerResult {
  readonly status: "succeeded" | "failed" | "cancelled" | "interrupted";
  readonly result?: LifecycleResult;
  readonly error?: string;
  readonly errorData?: UiPromptError;
  readonly terminalReason?: LifecycleResult["terminalReason"];
}

export interface RunWorkerDeps {
  readonly currentRunInputs?: LifecycleSessionParams["currentRunInputs"];
  readonly getFatalError?: () => Error | undefined;
  readonly onStepUsage?: RunStepUsageObserver;
  readonly lifecycle: RunLifecycle;
  readonly streamBridge: StreamBridge;
  readonly hookExecutor?: HookExecutor;
}

export interface RunWorkerStartOptions {
  readonly run: RunRecord;
  readonly onRunning: () => Promise<void>;
}

export interface ManagedRunRecord extends RunRecord {
  finalizationWriteBudget?: import("../../services/database/write-budget.js").DatabaseWriteBudget;
  readonly abortController: AbortController;
  readonly options: CreateRunOptions;
  completion?: Promise<RunCompletion>;
  releaseEnvironment?: () => void | Promise<void>;
  cancelReason?: string;
  cancelStatus?: "cancelled" | "interrupted";
  finalization?: {
    readonly outcome: RunWorkerResult;
    readonly endedAt: number;
  };
  finalizationAttempt?: Promise<RunCompletion>;
  finalizationError?: import("./errors.js").RunFinalizationError;

  inputCloseReason?: string;
  fatalError?: Error;
  inputClosure?: Promise<void>;
  status: RunStatus;
  startedAt?: number;
  endedAt?: number;
  error?: string;
  errorData?: UiPromptError;
  terminalReason?: LifecycleResult["terminalReason"];
}

export type { RunStatus, TriggerSource };
