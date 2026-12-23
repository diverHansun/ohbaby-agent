import type { SessionConfigScope } from "../../config/session-scope.js";
import type { ContextModel } from "../run-model.js";
import type { PreparedRequestSettings } from "ohbaby-llm";
import type {
  ConversationChange,
  SummaryRequestRecord,
} from "../message/types.js";
import type { ReasoningIntent } from "ohbaby-llm";
import type { ModelOrigin } from "ohbaby-llm";
import type { MediaRejectionStore } from "./media-rejections.js";
import type { BusInstance } from "../../bus/index.js";
import type { ModelMessage, ModelToolDefinition } from "ohbaby-llm";
import type { MessageManager, MessageWithParts } from "../message/index.js";
import type { EnvironmentInfo } from "../system-prompt/types.js";
import type { ReminderCollector } from "../../services/reminder/index.js";
import type { ToolDefinition } from "../tool-scheduler/index.js";
import type { CompactionThresholds } from "./constants.js";
import type { Logger } from "../../observability/logger.js";

export interface SystemPromptProviderInput {
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly directory: string;
  /** Session project root for project instructions; defaults to directory. */
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly isSubagent: boolean;
  readonly agentName?: string;
  readonly toolNames: readonly string[];
}

export interface SystemPromptProvider {
  build(input: SystemPromptProviderInput): Promise<string>;
  detectEnvironment?(
    input: SystemPromptProviderInput,
  ): Promise<EnvironmentInfo>;
}

export interface TokenCounter {
  estimateTokens(content: string): number;
  getBudget?(
    modelId: string,
    options?: {
      readonly requestedOutputTokens?: number;
      readonly safetyMarginTokens?: number;
      readonly usedInputTokens?: number;
    },
  ): {
    readonly contextWindowTokens: number;
    readonly inputBudgetTokens: number;
    readonly maxOutputTokens: number;
    readonly modelId: string;
    readonly remainingInputTokens: number;
    readonly reservedOutputTokens: number;
    readonly safetyMarginTokens: number;
    readonly usageRatio: number;
    readonly usedInputTokens: number;
  };
  getLimit(modelId: string): number;
}

export interface SummaryRequestResult {
  readonly text: string;
  readonly summaryMessageId: string;
  readonly requests: readonly SummaryRequestRecord[];
}

export interface ContextLLMClient {
  generateSummary(input: {
    readonly promptCacheSessionId?: string;
    readonly request: PreparedModelRequest;
    readonly sessionId: string;
    readonly contextScopeId?: string;
    readonly summaryMessageId: string;
    readonly compactionId: string;
    readonly attempt: number;
    readonly onRequestRecord?: (record: SummaryRequestRecord) => void;
    readonly signal?: AbortSignal;
  }): Promise<SummaryRequestResult>;
}

export interface AssembledContext {
  readonly initiatingUserMessageId?: string;
  /** Resolved only for the current request and storage owner. Never persisted. */
  readonly media?: import("./session-media-projection.js").ResolvedMedia;
  /** Shared ledger-filtered records, including retired parts for reminder event facts. */
  readonly fullHistory?: readonly MessageWithParts[];
  readonly modelOrigin?: ModelOrigin;
  readonly systemPrompt: string;
  readonly history: readonly MessageWithParts[];
  readonly hasSummary: boolean;
  readonly assembledAt: number;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly isSubagent: boolean;
}

export interface ContextAssemblyOptions {
  readonly runModel: ContextModel;
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
  readonly modelOrigin?: ModelOrigin;
  readonly agentName?: string;
  readonly contextScopeId?: string;
  /** Session project root for project instructions; defaults to directory. */
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly isSubagent: boolean;
  readonly toolNames: readonly string[];
  readonly promptSnapshot?: AgentRunPromptSnapshot;
}

export interface AgentRunPromptSnapshot {
  readonly initiatingUserMessageId?: string;
  readonly systemPrompt: string;
  readonly environment?: EnvironmentInfo;
}

export interface CreateRunPromptSnapshotInput extends SystemPromptProviderInput {
  readonly runModel: ContextModel;
  /** The initiating input, when this run starts from a new user message. */
  readonly initiatingUserMessageId?: string;
}

export interface PreparedModelRequest {
  readonly conversationChange?: ConversationChange;
  readonly settings?: PreparedRequestSettings;
  readonly inputIds?: readonly string[];
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ModelToolDefinition[] | undefined;
}

export interface ContextUsage {
  readonly currentTokens: number;
  readonly contextLimit: number;
  readonly inputBudgetTokens?: number;
  readonly reservedOutputTokens?: number;
  readonly safetyMarginTokens?: number;
  readonly usageRatio: number;
  readonly remainingTokens: number;
  readonly modelId: string;
}

export type ContextOccupancyComposition =
  import("ohbaby-sdk").UiContextOccupancyComposition;

export type CompressionStatus =
  | "compressed"
  | "skipped"
  | "failed"
  | "inflated";

export type CompressionSkipReason = "stale" | "too-short" | "window-too-small";

interface CompressionMetrics {
  readonly omittedParts?: number;
  readonly requests?: readonly SummaryRequestRecord[];
  readonly originalTokens: number;
  readonly newTokens: number;
  readonly savedTokens: number;
}

export type CompressionResult =
  | (CompressionMetrics & {
      readonly status: "compressed";
      readonly summaryMessageId: string;
    })
  | (CompressionMetrics & {
      readonly status: "skipped";
      readonly reason: CompressionSkipReason;
    })
  | (CompressionMetrics & {
      readonly status: "failed";
      readonly error: string;
    })
  | (CompressionMetrics & { readonly status: "inflated" });

export type CompactStatus = "not-needed" | "compacted" | "failed" | "inflated";

export interface CompactOptions {
  readonly instructions?: string;
  readonly runModel: ContextModel;
  readonly signal?: AbortSignal;
  readonly requestSettings?: PreparedRequestSettings;
  readonly reasoning?: ReasoningIntent;
  readonly modelOrigin?: ModelOrigin;
  readonly agentName?: string;
  readonly directory: string;
  /** Session project root for project instructions; defaults to directory. */
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly contextScopeId?: string;
  readonly force?: boolean;
  readonly isSubagent?: boolean;
  readonly modelId: string;
  readonly toolNames: readonly string[];
  readonly tools: readonly ModelToolDefinition[] | undefined;
}

export interface CompactResult {
  readonly omittedParts?: number;
  readonly status: CompactStatus;
  readonly usageBefore: ContextUsage;
  readonly usageAfter: ContextUsage;
  readonly compression?: CompressionResult;
  readonly error?: string;
}

export interface PrepareStepInput {
  readonly targets?: import("../../execution/types.js").ExecutionTargets;
  readonly executionId?: string;
  readonly promptCacheSessionId?: string;
  readonly sessionOwnerId?: string;
  readonly sessionScratchDirectory?: string;
  readonly scratchIsWorkingDirectory?: boolean;
  readonly runModel: ContextModel;
  readonly requestSettings?: PreparedRequestSettings;
  readonly runId?: string;
  /** Durable first-delivery inputs, excluded from compressible history. */
  readonly protectedInputs?: readonly MessageWithParts[];
  readonly reasoning?: ReasoningIntent;
  readonly modelOrigin?: ModelOrigin;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly directory: string;
  /** Session project root for project instructions; defaults to directory. */
  readonly projectRoot?: string;
  readonly configScope?: SessionConfigScope;
  readonly modelId: string;
  readonly signal?: AbortSignal;
  /** Stable system prompt captured once for this lifecycle run. */
  readonly promptSnapshot?: AgentRunPromptSnapshot;
  readonly agentName?: string;
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
  /** Fires once after an actual automatic compaction rung is selected, before history mutation. */
  readonly onCompactionStarted?: () => void;
  /** Ephemeral model-only directives measured and sent exactly once, but never persisted. */
  readonly tailDirectives?: readonly ModelMessage[];
  /** Pre-allocated id of this step's assistant; enables reminders anchored to it. */
  readonly reminderAnchorId?: string;
  readonly toolNames: readonly string[];
  readonly toolDefinitions?: readonly ToolDefinition[];
  readonly tools: readonly ModelToolDefinition[] | undefined;
  readonly isSubagent?: boolean;
  readonly force?: boolean;
  /** The provider rejected the preceding ordinary request before producing a reply. */
  readonly overflowRecovery?: { readonly autoSkipped: boolean };
}

export interface PreparedStep {
  /** The immutable prepared request actually consumed by the provider call. */
  readonly request: PreparedModelRequest;
  /** Message identity for recognizing the initiating upload before recovery. */
  readonly context?: Pick<
    AssembledContext,
    "initiatingUserMessageId" | "history"
  >;
  readonly usage: ContextUsage;
  readonly composition?: ContextOccupancyComposition;
  readonly compaction?: CompactResult;
  readonly assembledAt: number;
  readonly hasSummary: boolean;
  /** Raw model-request estimate for this exact request, not provider wire-token usage. */
  readonly sentHeuristic: number;
  /** Local response correlation only. Never part of the provider request. */
  readonly measurementId?: string;
}

export interface ContextManager {
  assemble(
    sessionId: string,
    directory: string,
    options: ContextAssemblyOptions,
  ): Promise<AssembledContext>;
  getUsage(input: {
    readonly requestSettings?: PreparedRequestSettings;
    readonly runModel: ContextModel;
    readonly context: AssembledContext;
    readonly modelId: string;
    readonly tools: readonly ModelToolDefinition[] | undefined;
    readonly toolDefinitions?: readonly ToolDefinition[];
  }): ContextUsage & { readonly composition?: ContextOccupancyComposition };
  createRunPromptSnapshot(
    input: CreateRunPromptSnapshotInput,
  ): Promise<AgentRunPromptSnapshot>;
  updateCalibrationFactor(
    sessionId: string,
    actualInputTokens: number,
    sentHeuristic: number,
    contextScopeId: string | undefined,
    runModel: ContextModel,
    measurementId?: string,
  ): void;
  compact(sessionId: string, options: CompactOptions): Promise<CompactResult>;
  prepareStep(input: PrepareStepInput): Promise<PreparedStep>;
  disposeScope(sessionId: string, contextScopeId: string): void;
  disposeSession(sessionId: string): void;
}

export interface ContextManagerOptions {
  readonly mediaRejections?: MediaRejectionStore;
  readonly resolveStorageOwnerId?: (sessionId: string) => Promise<string>;
  readonly logger?: Logger;
  /** Ledger-backed projection: pending/unsent runtime inputs cannot enter summaries. */
  readonly filterModelHistory?: (
    messages: readonly MessageWithParts[],
  ) => Promise<readonly MessageWithParts[]>;
  readonly bus: BusInstance;
  readonly messageManager: MessageManager;
  readonly systemPromptProvider: SystemPromptProvider;
  /** Collects host reminders for requests that carry a reminder anchor. */
  readonly collectReminders?: ReminderCollector;
  readonly now?: () => number;
  readonly compactionThresholds?: Partial<CompactionThresholds>;
  readonly compressionThreshold?: number;
  readonly summaryAgentName?: string;
  /** Receives a detached copy of each occupancy payload for diagnostics and tests. */
  readonly onRequestMeasured?: (request: PreparedModelRequest) => void;
  readonly onWarning?: (message: string, error?: unknown) => void;
}
