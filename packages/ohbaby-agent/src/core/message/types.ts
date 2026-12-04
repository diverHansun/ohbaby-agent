import type { ModelUsageEntry } from "./usage-history.js";
import type { ToolExecutionObservation } from "../tool-scheduler/types.js";
import type { ModelState, ModelToolDefinition } from "ohbaby-llm";
import type { ModelMessage, ModelRequestAttempt, TokenUsage } from "ohbaby-llm";

export type MessageRole = "user" | "assistant" | "system";

/** Configuration material actually adopted by a completed model request. */
export type ConversationChange =
  | {
      readonly kind: "baseline";
      readonly route: string;
      readonly summaryId?: string;
      readonly removedToolNames?: readonly string[];
      readonly effort?: string;
      readonly tools?: readonly ModelToolDefinition[];
    }
  | {
      readonly kind: "update";
      readonly messageId: string;
      readonly position: "before" | "after";
      /** Registry positions when new names were interleaved with existing tools. */
      readonly toolPositions?: readonly number[];
      readonly effort?: string;
      readonly tools?: readonly ModelToolDefinition[];
    }
  | { readonly kind: "reuse" };

/** A model request attempt attributed to one step of an agent run. */
export type AgentStepRequestRecord = ModelRequestAttempt & {
  readonly runId: string;
  readonly messageId: string;
  readonly step: number;
  readonly purpose: "agent-step";
  readonly conversationChange?: ConversationChange;
  /** Immutable current-run input membership of this exact prepared request. */
  readonly inputIds?: readonly string[];
  readonly endTimeSource?: "recovery";
};

/** A compact attempt owns a future summary, without inventing an ordinary run. */
export type SummaryRequestRecord = ModelRequestAttempt & {
  readonly compactionId: string;
  readonly messageId: string;
  readonly purpose: "context-summary";
  readonly inputIds?: readonly string[];
  readonly endTimeSource?: "recovery";
};

export type ModelRequestRecord = AgentStepRequestRecord | SummaryRequestRecord;

export interface MessageTime {
  readonly created: number;
  readonly updated?: number;
  readonly completed?: number;
}

export interface PartTime {
  readonly compacted?: number;
}

export interface RuntimeInputOrigin {
  readonly kind:
    | "user-steer"
    | "background-task-result"
    | "subagent-result"
    | "subagent-status"
    | "subagent-message";
  readonly inputId: string;
  readonly targetRunId: string;
  readonly sourceId: string;
}

interface MessageBase {
  readonly runtimeInput?: RuntimeInputOrigin;
  readonly runId?: string;
  readonly id: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly role: MessageRole;
  readonly time: MessageTime;
}

export interface UserMessage extends MessageBase {
  readonly role: "user";
  readonly agent: string;
  readonly model?: {
    readonly providerId: string;
    readonly modelId: string;
  };
  readonly system?: string;
  readonly tools?: Record<string, boolean>;
}

export interface AssistantMessage extends MessageBase {
  readonly modelRequests?: readonly ModelRequestRecord[];
  readonly role: "assistant";
  readonly agent: string;
  readonly parentId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly finish?: string;
  readonly error?: MessageError;
}

export interface SystemMessage extends MessageBase {
  readonly role: "system";
  readonly kind: "abort" | "error" | "info";
  readonly agent?: string;
}

export type Message = UserMessage | AssistantMessage | SystemMessage;

export type MessageError =
  | {
      readonly name: "ProviderAuthError";
      readonly providerId: string;
      readonly message: string;
    }
  | {
      readonly name: "MessageOutputLengthError";
      readonly kind?: "text" | "tool_calls" | "no_text";
      readonly toolNames?: readonly string[];
    }
  | { readonly name: "MessageContentFilterError" }
  | { readonly name: "MessageStreamInterruptedError"; readonly retried?: true }
  | { readonly name: "MessageAbortedError"; readonly message: string }
  | {
      readonly name: "APIError";
      readonly message: string;
      readonly statusCode?: number;
      readonly isRetryable: boolean;
    }
  | { readonly name: "Unknown"; readonly message: string };

export interface PartBase {
  readonly id: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly contextScopeId?: string;
  readonly orderIndex: number;
  readonly time?: PartTime;
}

export interface PartMetadata {
  readonly execution?: ToolExecutionObservation;
  readonly tokenUsage?: TokenUsage;
  readonly [key: string]: unknown;
}

/** The immutable bytes are stored under the owning session, outside SQLite. */
export interface SessionMediaRef {
  /** Original display name of a user upload. Never used to construct a path. */
  readonly name?: string;
  readonly path: string;
  readonly mimeType: string;
  readonly byteLength: number;
  /** Position in the accompanying text. Omit to append after all text. */
  readonly afterText?: number;
}

export interface TextPart extends PartBase {
  readonly media?: readonly SessionMediaRef[];
  readonly type: "text";
  readonly text: string;
  readonly synthetic?: boolean;
  readonly ignored?: boolean;
  readonly metadata?: PartMetadata;
}

export interface ReasoningPart extends PartBase {
  readonly type: "reasoning";
  readonly endReason?: "normal" | "interrupted" | "failed";
  readonly text: string;
  readonly metadata?: PartMetadata;
}

export interface ToolPart extends PartBase {
  readonly type: "tool";
  readonly callId: string;
  readonly tool: string;
  readonly state: ToolState;
  readonly metadata?: PartMetadata;
}

export type ToolState =
  | {
      readonly status: "pending";
      readonly input: Record<string, unknown>;
      readonly raw: string;
    }
  | {
      readonly status: "running";
      readonly input: Record<string, unknown>;
      readonly title?: string;
    }
  | {
      readonly status: "completed";
      readonly media?: readonly SessionMediaRef[];
      readonly input: Record<string, unknown>;
      readonly output: string;
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly status: "error";
      readonly media?: readonly SessionMediaRef[];
      readonly output?: string;
      readonly input: Record<string, unknown>;
      readonly error: string;
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly status: "aborted";
      readonly input: Record<string, unknown>;
      readonly error: "Tool execution aborted by user";
      readonly output?: string;
      readonly metadata?: Record<string, unknown>;
    };

export interface ModelStatePart extends PartBase {
  readonly type: "model-state";
  readonly modelState: ModelState;
  readonly metadata?: PartMetadata;
}

export type Part = TextPart | ReasoningPart | ToolPart | ModelStatePart;

export interface MessageWithParts {
  readonly info: Message;
  readonly parts: readonly Part[];
}

export type CreateMessageInput = {
  /** Assign this append its position under the history write lock. */
  readonly appendToHistory?: boolean;
  readonly runtimeInput?: RuntimeInputOrigin;
  readonly id?: string;
  readonly runId?: string;
} & (
  | {
      readonly sessionId: string;
      readonly contextScopeId?: string;
      readonly role: "user";
      readonly agent: string;
      readonly model?: UserMessage["model"];
      readonly system?: string;
      readonly tools?: Record<string, boolean>;
    }
  | {
      readonly sessionId: string;
      readonly contextScopeId?: string;
      readonly role: "assistant";
      readonly modelRequests?: readonly ModelRequestRecord[];
      readonly agent: string;
      readonly parentId?: string;
      readonly providerId?: string;
      readonly modelId?: string;
    }
  | {
      readonly sessionId: string;
      readonly contextScopeId?: string;
      readonly role: "system";
      readonly kind: SystemMessage["kind"];
      readonly agent?: string;
    }
);

export type UpdateMessagePatch = Partial<
  Pick<AssistantMessage, "finish" | "error" | "modelRequests"> & {
    readonly time: Partial<MessageTime>;
  }
>;

export type CreatePartInput =
  | Omit<TextPart, keyof PartBase>
  | Omit<ReasoningPart, keyof PartBase>
  | Omit<ToolPart, keyof PartBase>
  | Omit<ModelStatePart, keyof PartBase>;

export interface UpdatePartPatch {
  readonly text?: string;
  readonly delta?: string;
  readonly state?: ToolState;
  readonly time?: PartTime;
  readonly metadata?: PartMetadata;
}

export interface MessageIdGenerator {
  messageId(): string;
  partId(): string;
}

export interface MessageScopeFilter {
  /**
   * Exact scope to read. `undefined` means the primary scope; omitting the
   * filter argument means all scopes in the session.
   */
  readonly contextScopeId: string | undefined;
}

export interface CommitCompactionInput {
  readonly compactedAt: number;
  readonly signal?: AbortSignal;
  readonly expectedParts: readonly Part[];
  readonly expectedMessages?: readonly MessageWithParts[];
  readonly contextScopeId?: string;
  readonly sessionId: string;
  readonly summary?: {
    readonly messageId?: string;
    readonly agent: string;
    readonly text: string;
    readonly modelRequests?: readonly ModelRequestRecord[];
    readonly metadata?: Record<string, unknown>;
  };
}

export interface CommitCompactionResult {
  readonly summary?: {
    readonly message: AssistantMessage;
    readonly part: TextPart;
  };
  readonly updatedParts: readonly Part[];
}

export interface StoreCompactionInput {
  readonly compactedAt: number;
  readonly signal?: AbortSignal;
  readonly expectedParts: readonly Part[];
  readonly expectedMessages?: readonly MessageWithParts[];
  readonly contextScopeId?: string;
  readonly sessionId: string;
  readonly summary?: {
    readonly data: Omit<TextPart, keyof PartBase>;
    readonly message: AssistantMessage;
    readonly partId: string;
  };
  readonly updatedAt: number;
}

export interface CommitModelStepInput {
  readonly assistantMessageId: string;
  readonly textPartId?: string;
  readonly text?: string;
  readonly modelState: ModelState;
  readonly tools: readonly {
    readonly callId: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly argumentsJson: string;
    readonly metadata?: PartMetadata;
  }[];
  readonly tokenUsage?: TokenUsage;
  readonly finishReason: string;
  readonly completedAt: number;
}

export interface CommitModelStepResult {
  readonly message: AssistantMessage;
  readonly modelStatePart: ModelStatePart;
  readonly textPart?: TextPart;
  readonly toolParts: readonly ToolPart[];
}

export interface StoreModelStepInput extends CommitModelStepInput {
  readonly statePartId: string;
  readonly newTextPartId: string;
  readonly toolPartIds: readonly string[];
}

/** Read-only execution association for summaries, which deliberately have no runId. */
export interface RunSummaryWindow {
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly nextStartedAt?: number;
}

export interface MessagePageOptions {
  readonly limit?: number;
  readonly before?: string;
  readonly after?: string;
  readonly scope?: MessageScopeFilter;
  /** Only valid for a run page with an explicit scope. Includes retired summaries. */
  readonly includeRunSummaries?: RunSummaryWindow;
  /** Transcript pages exclude unpositioned rows before applying the cursor and limit.
   * SQLite reads the input ledger in the page query; memory uses this predicate. */
  readonly positionedForTranscript?: (message: Message) => boolean;
}

export interface MessagePage {
  readonly messages: MessageWithParts[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  readonly firstMessageId?: string;
  readonly lastMessageId?: string;
}

export interface SaveReasoningPartInput {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly messageId: string;
  readonly partId: string;
  readonly text: string;
  readonly endReason?: ReasoningPart["endReason"];
  readonly metadata?: PartMetadata;
}

export interface MessageCommittedChange {
  readonly createdMessageIds?: readonly string[];
  readonly sessionId: string;
  readonly messages?: readonly Message[];
  readonly parts?: readonly Part[];
  readonly removedMessageIds?: readonly string[];
}

/** Application owner serializes DB writes and projection acceptance per session. */
export interface MessageCommitCoordinator {
  run<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  onCommitted(change: MessageCommittedChange): void | Promise<void>;
  onProjectionError(sessionId: string, error: unknown): void;
}

export interface UpdatePartCondition {
  /** Check inside the store write transaction; a terminal tool is returned unchanged. */
  readonly ifToolUnfinished?: boolean;
}

export interface MessageManager {
  markRewound(
    sessionId: string,
    fromMessageId: string,
    rewoundAt: string,
  ): Promise<readonly string[]>;
  /** Publish removals after a compound rewind transaction has committed. */
  notifyRewound(
    sessionId: string,
    messageIds: readonly string[],
  ): Promise<void>;
  readonly runtimeInputMemory?: RuntimeInputMemoryParticipant;
  getPart(partId: string): Promise<Part | undefined>;
  setCommitCoordinator(coordinator: MessageCommitCoordinator | undefined): void;
  saveReasoningPart(
    input: SaveReasoningPartInput,
  ): Promise<ReasoningPart | undefined>;
  listPageBySession(
    sessionId: string,
    options?: MessagePageOptions,
  ): Promise<MessagePage>;
  listPageByRun(
    sessionId: string,
    runId: string,
    options?: MessagePageOptions,
  ): Promise<MessagePage>;
  listByIds(
    sessionId: string,
    messageIds: readonly string[],
  ): Promise<MessageWithParts[]>;
  commitModelStep(input: CommitModelStepInput): Promise<CommitModelStepResult>;
  createMessage(input: CreateMessageInput): Promise<Message>;
  updateMessage(messageId: string, patch: UpdateMessagePatch): Promise<Message>;
  appendPart(messageId: string, input: CreatePartInput): Promise<Part>;
  appendModelContextPart(messageId: string, text: string): Promise<TextPart>;
  updatePart(
    partId: string,
    patch: UpdatePartPatch,
    condition?: UpdatePartCondition,
  ): Promise<Part>;
  commitCompaction(
    input: CommitCompactionInput,
  ): Promise<CommitCompactionResult | undefined>;
  listModelUsage?(
    sessionId: string,
    scope: MessageScopeFilter,
  ): Promise<readonly ModelUsageEntry[]>;
  listBySession(
    sessionId: string,
    options?: MessageScopeFilter,
  ): Promise<MessageWithParts[]>;
  removeMessage(messageId: string): Promise<void>;
  removeMessages(sessionId: string): Promise<void>;
  toModelMessages(
    sessionId: string,
    options?: MessageScopeFilter,
  ): Promise<ModelMessage[]>;
}

export interface MessageStore {
  markRewound(
    sessionId: string,
    fromMessageId: string,
    rewoundAt: string,
  ): Promise<readonly string[]>;
  readonly runtimeInputMemory?: RuntimeInputMemoryParticipant;
  getPart(partId: string): Promise<Part | undefined>;
  saveReasoningPart(
    input: SaveReasoningPartInput & { readonly updatedAt: number },
  ): Promise<ReasoningPart | undefined>;
  listPageBySession(
    sessionId: string,
    options?: MessagePageOptions,
  ): Promise<MessagePage>;
  listPageByRun(
    sessionId: string,
    runId: string,
    options?: MessagePageOptions,
  ): Promise<MessagePage>;
  listByIds(
    sessionId: string,
    messageIds: readonly string[],
  ): Promise<MessageWithParts[]>;
  commitModelStep(input: StoreModelStepInput): Promise<CommitModelStepResult>;
  insertMessage(message: Message, appendToHistory?: boolean): Promise<Message>;
  getMessage(messageId: string): Promise<Message | undefined>;
  updateMessage(messageId: string, patch: UpdateMessagePatch): Promise<Message>;
  appendPart(input: {
    readonly message: Message;
    readonly partId: string;
    readonly data: CreatePartInput;
    readonly updatedAt: number;
  }): Promise<Part>;
  appendModelContextPart(input: {
    readonly messageId: string;
    readonly partId: string;
    readonly text: string;
    readonly updatedAt: number;
  }): Promise<{ readonly inserted: boolean; readonly part: TextPart }>;
  updatePart(
    partId: string,
    patch: Omit<UpdatePartPatch, "delta">,
    updatedAt: number,
    condition?: UpdatePartCondition,
  ): Promise<Part>;
  commitCompaction(
    input: StoreCompactionInput,
  ): Promise<CommitCompactionResult | undefined>;
  listModelUsage?(
    sessionId: string,
    scope: MessageScopeFilter,
  ): Promise<readonly ModelUsageEntry[]>;
  listBySession(
    sessionId: string,
    options?: MessageScopeFilter,
  ): Promise<MessageWithParts[]>;
  deleteMessage(messageId: string): Promise<void>;
  deleteBySession(sessionId: string): Promise<void>;
}

/** Synchronous participant for the in-memory queue/input/message atomic commit. */
export interface RuntimeInputMemoryParticipant {
  updateInfo(message: Message): void;
  nextCreatedAt(
    sessionId: string,
    scope: string | undefined,
    now: number,
  ): number;
  get(messageId: string): MessageWithParts | undefined;
  put(message: MessageWithParts): void;
}
