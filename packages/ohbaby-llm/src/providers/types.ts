import type { ResolvedReasoning } from "./reasoning.js";
import type { NativeOutput, ModelState } from "./native-state.js";
import type { TokenUsageDiagnosticReporter } from "./token-usage.js";

import type { InterfaceProviderKind } from "../config/types.js";
export type { InterfaceProviderKind } from "../config/types.js";

export type LLMRequestPurpose =
  | "agent-step"
  | "context-summary"
  | "session-title"
  | "auto-review";

export type PromptCacheRequestStrategy =
  | "observe-only"
  | "openai-keyed-implicit"
  | "anthropic-top-level-auto"
  | "anthropic-explicit-last-block";

export type InterfaceProviderPromptCache =
  | {
      readonly strategy: "openai-keyed-implicit";
      readonly key: string;
      readonly reason: string;
    }
  | {
      readonly strategy: Exclude<
        PromptCacheRequestStrategy,
        "openai-keyed-implicit"
      >;
      readonly key?: never;
      readonly reason: string;
      /** Last historical ModelMessage index; excludes an appended summary instruction. */
      readonly messageBoundary?: number;
    };

export type InterfaceProviderFinishReason =
  | "stop"
  | "tool_calls"
  | "length"
  | "content_filter";

export interface InputTokenBreakdown {
  readonly uncached: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  /** Availability of each cache field in the provider source, not request success. */
  readonly observed: {
    readonly cacheRead: boolean;
    readonly cacheWrite: boolean;
  };
}

export interface InterfaceProviderTokenUsage {
  /** All input tokens, inclusive of cache usage even without optional details. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Reported subset of outputTokens; absent when unavailable or invalid. */
  readonly reasoningTokens?: number;
  /** Always inputTokens + outputTokens. */
  readonly totalTokens: number;
  /** Optional because providers do not always expose cache source fields. */
  readonly inputBreakdown?: InputTokenBreakdown;
}

export interface InterfaceProviderToolCallDelta {
  index?: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

interface ModelCacheBreakpoint {
  readonly prompt_cache_breakpoint?: { readonly mode: "explicit" };
}
export interface ModelTextPart extends ModelCacheBreakpoint {
  /** Host provenance only; protocol converters must strip it. */
  readonly source?: "system-reminder";
  readonly type: "text";
  readonly text: string;
  readonly cacheControl?: {
    readonly type: "ephemeral";
    readonly ttl?: "5m" | "1h";
  };
}
export interface ModelImagePart extends ModelCacheBreakpoint {
  readonly type: "image_url";
  readonly image_url: {
    readonly url: string;
    readonly detail?: "auto" | "low" | "high";
  };
}
export interface ModelAudioPart extends ModelCacheBreakpoint {
  readonly type: "input_audio";
  readonly input_audio: {
    readonly data: string;
    readonly format: "wav" | "mp3";
  };
}
export interface ModelVideoPart extends ModelCacheBreakpoint {
  readonly type: "video_url";
  readonly video_url: { readonly url: string };
}
export type ModelMediaPart = ModelImagePart | ModelAudioPart | ModelVideoPart;
export type ModelToolPart = ModelTextPart | ModelMediaPart;
export interface ModelFilePart extends ModelCacheBreakpoint {
  readonly type: "file";
  readonly file: {
    readonly file_data?: string;
    readonly file_id?: string;
    readonly filename?: string;
  };
}
export interface ModelRefusalPart {
  readonly type: "refusal";
  readonly refusal: string;
}
export interface ModelToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}
/** Position in the prepared ModelMessage array, before protocol-specific conversion. */
export interface ConversationUpdate {
  readonly beforeMessage: number;
  readonly effort?: string;
  readonly tools?: readonly ModelToolDefinition[];
}
export interface ConversationProjection {
  readonly baseEffort?: string;
  readonly baseTools?: readonly ModelToolDefinition[];
  readonly updates: readonly ConversationUpdate[];
}
export interface ConversationUpdateCapabilities {
  readonly effort: boolean;
  readonly tools: boolean;
}
export interface ModelToolCall {
  readonly callId: string;
  readonly name: string;
  readonly argumentsJson: string;
}
export type ModelMessage =
  | {
      readonly role: "system";
      readonly content: string | readonly ModelTextPart[];
      readonly name?: string;
    }
  | {
      readonly role: "developer";
      readonly content: string | readonly ModelTextPart[];
      readonly name?: string;
    }
  | {
      readonly role: "user";
      readonly content:
        | string
        | readonly (ModelTextPart | ModelMediaPart | ModelFilePart)[];
      readonly name?: string;
    }
  | {
      readonly role: "assistant";
      readonly content?:
        | string
        | readonly (ModelTextPart | ModelRefusalPart)[]
        | null;
      readonly name?: string;
      readonly toolCalls?: readonly ModelToolCall[];
      readonly reasoningText?: string;
      readonly modelState?: ModelState;
      readonly refusal?: string | null;
      readonly audio?: { readonly id: string } | null;
    }
  | {
      readonly role: "tool";
      readonly isError?: boolean;
      readonly callId: string;
      readonly content: string | readonly ModelToolPart[];
    };

export interface InterfaceProviderStreamEvent {
  nativeOutput?: NativeOutput;
  reasoningTokens?: number;
  textDelta?: string;
  reasoningTextDelta?: string;
  toolCallDeltas?: InterfaceProviderToolCallDelta[];
  finishReason?: InterfaceProviderFinishReason;
  rawFinishReason?: string;
  tokenUsage?: InterfaceProviderTokenUsage;
}

export interface InterfaceProviderRequest {
  model: string;
  messages: readonly ModelMessage[];
  temperature?: number;
  reasoning?: ResolvedReasoning;
  maxTokens: number;
  tools?: readonly ModelToolDefinition[];
  signal?: AbortSignal;
  /** Observed raw stream activity; synchronous, cheap, and must not throw. */
  onActivity?: () => void;
  purpose?: LLMRequestPurpose;
  sessionId?: string;
  contextScopeId?: string;
  promptCache: InterfaceProviderPromptCache;
  conversationProjection?: ConversationProjection;
}

export interface CreateInterfaceProviderOptions {
  id: string;
  interfaceProvider?: InterfaceProviderKind;
  apiKey: string;
  baseUrl: string;
  /** Model explicitly enabled for native conversation updates by the selected profile. */
  readonly conversationUpdateModel?: string;
  readonly tokenUsageReporter?: TokenUsageDiagnosticReporter;
}

export interface InterfaceProviderInstance<TClient = unknown> {
  /** Default adapters initiate I/O in the call; lazy adapters opt into first-next timing. */
  readonly streamStart?: "call" | "iterator";
  conversationUpdateCapabilities?(
    model: string,
    reasoning?: ResolvedReasoning,
  ): ConversationUpdateCapabilities;
  id: string;
  kind: InterfaceProviderKind;
  client: TClient;
  streamResponse(
    request: InterfaceProviderRequest,
  ): Promise<AsyncIterable<InterfaceProviderStreamEvent>>;
  isAbortError(error: unknown): boolean;
}
