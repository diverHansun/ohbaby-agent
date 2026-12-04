import { parseToolArguments } from "../providers/tool-arguments.js";
import { sliceHeadSafe } from "../providers/sanitize-unicode.js";
import { randomUUID } from "node:crypto";
import { ModelRequestValidationError } from "../providers/request-validation-error.js";
import { agentStepRetry, providerErrorDetail } from "./provider-error.js";
import {
  ProviderStreamEofError,
  ProviderStreamFailureError,
} from "../providers/stream-errors.js";
import {
  createIdleWatchdog,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  validateStreamIdleTimeoutMs,
} from "./idle-watchdog.js";
import {
  ModelObservationError,
  RequestAttemptObserver,
} from "./request-observation.js";
import type {
  ModelRequestAttempt,
  ModelRequestObservation,
  PreparedRequestSettings,
} from "./types.js";
/**
 * Streaming chat completion with automatic message accumulation.
 *
 * This module provides enhanced streaming that transparently accumulates
 * chat completion responses into complete messages without requiring
 * consumers to manually reconstruct them from chunks.
 *
 * Design Principles:
 * - SRP: Single responsibility - handle stream parsing and accumulation
 * - DRY: Implement message accumulation once, reuse in all consumers
 * - KISS: Simple interface, transparent behavior
 */

import type {
  ModelMessage,
  ModelResponseSnapshot,
  ToolCallSnapshot,
} from "./types.js";
import type {
  LLMClientInstance,
  StreamingResponse,
  ParsedToolCall,
  ModelFinishReason,
  StreamingTokenUsage,
  TokenUsage,
} from "./types.js";
import {
  ProviderRetryExhaustedError,
  ProviderStreamInterruptedError,
  isProviderTransportError,
  isRetryableProviderError,
  nextRetryDelayMs,
  resolveProviderRetryPolicy,
  retryReason,
  type ProviderRetryPolicy,
} from "./retry.js";
import {
  ProviderRequestError,
  ToolCallParseError,
  isContextOverflowError,
} from "./errors.js";
import {
  ModelStateSchema,
  NativeOutputSchema,
  validateNativeProjection,
  type NativeOutput,
} from "../providers/native-state.js";
import {
  resolveRequestReasoning,
  type ReasoningIntent,
} from "../providers/reasoning.js";
import type { ReasoningConfig } from "../config/types.js";
import { resolvePromptCacheRequest } from "./prompt-cache.js";
import type {
  InterfaceProviderToolCallDelta,
  ModelToolDefinition,
  LLMRequestPurpose,
} from "../providers/index.js";

interface AccumulatedToolCall {
  providerIndex?: number;
  callId: string;
  name?: string;
  argumentsJson: string;
}

function appendToolCallDelta(
  slots: Map<number, AccumulatedToolCall>,
  delta: InterfaceProviderToolCallDelta,
): void {
  const { index, id, name, argumentsDelta } = delta;
  if (name !== undefined && typeof name !== "string")
    throw new ProviderStreamInterruptedError(
      new Error("Tool call name must be a string."),
      "protocol",
    );
  if (!id && !argumentsDelta && !name) {
    if (name !== "" || index === undefined) return;
    // An explicit blank may introduce a call. On an existing index it is a heartbeat.
    const existing = Array.from(slots.values()).filter(
      (slot) => slot.providerIndex === index,
    );
    if (existing.length) {
      if (existing.length === 1) existing[0].name ??= "";
      return;
    }
  }
  const compatible = Array.from(slots.values()).filter(
    (slot) =>
      (index === undefined ||
        slot.providerIndex === undefined ||
        slot.providerIndex === index) &&
      (!id || !slot.callId || slot.callId === id),
  );
  const hasIdentity = index !== undefined || !!id;
  // Compatible but unidentified slots cannot override a positive ID or index match.
  const candidates = hasIdentity
    ? compatible.filter(
        (slot) =>
          (index !== undefined && slot.providerIndex === index) ||
          (id && slot.callId === id),
      )
    : compatible;
  let slot = candidates.at(0);
  if (
    candidates.length > 1 ||
    (!slot && (compatible.length > 0 || (!hasIdentity && !name))) ||
    (slot?.name && name && (!hasIdentity || name !== slot.name))
  ) {
    throw new ProviderStreamInterruptedError(
      new Error("Ambiguous tool call fragment identity"),
      "protocol",
    );
  }
  if (!slot) {
    // Keep the numeric snapshot index stable even when the wire omits or reuses it.
    let snapshotIndex =
      index !== undefined && !slots.has(index) ? index : slots.size;
    while (slots.has(snapshotIndex)) snapshotIndex++;
    slot = { callId: "", argumentsJson: "" };
    slots.set(snapshotIndex, slot);
  }
  if (index !== undefined) slot.providerIndex = index;
  if (id) slot.callId = id;
  if (name || slot.name === undefined) slot.name = name;
  if (argumentsDelta) slot.argumentsJson += argumentsDelta;
}

function toStreamingTokenUsage(usage: TokenUsage): StreamingTokenUsage {
  return {
    ...(usage.reasoningTokens === undefined
      ? {}
      : { reasoningTokens: usage.reasoningTokens }),
    ...(usage.inputBreakdown === undefined
      ? {}
      : { inputBreakdown: usage.inputBreakdown }),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

class RetrySleepAbortedError extends Error {
  constructor(readonly reason: unknown) {
    super("Retry sleep aborted");
    this.name = "RetrySleepAbortedError";
  }
}

function sortedToolCalls(
  accumulatedToolCalls: Map<number, AccumulatedToolCall>,
): ToolCallSnapshot[] {
  return Array.from(accumulatedToolCalls.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([index, call]) => ({
      index,
      callId: call.callId,
      name: call.name ?? "",
      argumentsJson: call.argumentsJson,
    }));
}

function buildCompleteMessage(
  accumulatedContent: string,
  accumulatedToolCalls: Map<number, AccumulatedToolCall>,
): ModelResponseSnapshot {
  if (accumulatedToolCalls.size > 0) {
    return {
      content: accumulatedContent === "" ? null : accumulatedContent,
      toolCalls: sortedToolCalls(accumulatedToolCalls),
    };
  }

  return {
    content: accumulatedContent === "" ? null : accumulatedContent,
  };
}

function buildAbortResponse(input: {
  readonly accumulatedContent: string;
  readonly accumulatedReasoning: string;
  readonly accumulatedToolCalls: Map<number, AccumulatedToolCall>;
  readonly rawFinishReason: string | undefined;
  readonly tokenUsage: TokenUsage | null;
}): StreamingResponse {
  const messageSnapshot: ModelResponseSnapshot =
    input.accumulatedToolCalls.size > 0
      ? {
          content:
            input.accumulatedContent === "" ? null : input.accumulatedContent,
          toolCalls: sortedToolCalls(input.accumulatedToolCalls),
        }
      : {
          content:
            input.accumulatedContent === "" ? null : input.accumulatedContent,
        };

  return {
    messageSnapshot,
    isComplete: true,
    rawFinishReason: input.rawFinishReason,
    reasoningText:
      input.accumulatedReasoning === ""
        ? undefined
        : input.accumulatedReasoning,
    streamStopReason: "user_aborted",
    tokenUsage:
      input.tokenUsage === null
        ? undefined
        : toStreamingTokenUsage(input.tokenUsage),
  };
}

function isUsageOnlyEvent(event: {
  readonly finishReason?: ModelFinishReason;
  readonly rawFinishReason?: string;
  readonly reasoningTextDelta?: string;
  readonly textDelta?: string;
  readonly tokenUsage?: TokenUsage;
  readonly toolCallDeltas?: readonly unknown[];
}): boolean {
  return (
    event.tokenUsage !== undefined &&
    event.textDelta === undefined &&
    event.reasoningTextDelta === undefined &&
    event.finishReason === undefined &&
    event.rawFinishReason === undefined &&
    (event.toolCallDeltas === undefined || event.toolCallDeltas.length === 0)
  );
}

function parseToolCalls(
  accumulatedToolCalls: Map<number, AccumulatedToolCall>,
): ParsedToolCall[] {
  return Array.from(accumulatedToolCalls.values()).map((call) => {
    if (call.name === undefined)
      throw new Error("Tool call is missing a string name.");
    const parsed = parseToolArguments(call.argumentsJson);
    return {
      callId: call.callId,
      name: call.name,
      arguments: parsed.input,
      ...(parsed.parseError === undefined
        ? {}
        : {
            parseError: parsed.parseError,
            rawArgumentsExcerpt: sliceHeadSafe(call.argumentsJson, 1024),
          }),
    };
  });
}

function validateRequestMaxTokens(
  value: number | undefined,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(
      `Invalid maxTokens: ${String(value)}. Must be a positive integer`,
    );
  }
  return value;
}

export function resolvePreparedRequestSettings(
  client: LLMClientInstance,
  input: {
    modelId?: string;
    reasoning?: ReasoningConfig | ReasoningIntent;
  } = {},
): PreparedRequestSettings {
  const config = client.config;
  const snapshot = input.reasoning;
  const model = input.modelId ?? config.model;
  const reasoning = resolveRequestReasoning({
    ...config,
    model,
    ...(snapshot && "explicit" in snapshot
      ? { reasoning: snapshot }
      : { override: snapshot }),
    purpose: "agent-step",
  });
  const capabilities = client.provider.conversationUpdateCapabilities?.(
    model,
    reasoning,
  );
  return Object.freeze({
    model,
    maxTokens: config.maxTokens,
    ...(config.temperature === undefined
      ? {}
      : { temperature: config.temperature }),
    reasoning,
    ...(capabilities?.effort || capabilities?.tools
      ? { conversationCapabilities: capabilities }
      : {}),
  });
}

/**
 * Stream chat completion and accumulate complete messages in real-time.
 *
 * This function solves the problem of having to manually reconstruct messages
 * from streaming chunks. It provides:
 * - Always-available complete messages for UI rendering and storage
 * - Automatic tool call parameter accumulation
 * - Proper error handling for user interruptions
 * - Token usage statistics when available
 *
 * Single Responsibility: Handle the mechanics of streaming parsing and
 * accumulation. Does not make decisions about what to do with the data.
 *
 * Design Decision - Two-Phase Tool Call Handling:
 * 1. Flow Phase: As chunks arrive, tool calls are accumulated but not parsed
 * 2. Complete Phase: When stream ends, tool call arguments are JSON-parsed
 *
 * Rationale: Tool call arguments come as fragments of JSON. Parsing before
 * they're complete would throw errors. Parse only after normal exhaustion
 * with a reliable provider finish reason.
 *
 * Design Decision - Partial Results on Interruption:
 * When user aborts with AbortSignal, we:
 * 1. Confirm the caller's AbortSignal is aborted
 * 2. Return accumulated content with streamStopReason=user_aborted
 * 3. Mark the snapshot final; Lifecycle saves cancellation without llm:complete
 *
 * An SDK abort without a local cancellation remains a provider failure.
 * A cancelled snapshot never authorizes tool execution or automatic retry.
 *
 * @param {LLMClientInstance} llmClient - Client instance with SDK and config
 * @param {ModelMessage[]} messages - Message history for context
 * @param {Object} [options] - Optional parameters
 * @param {AbortSignal} [options.signal] - Signal to interrupt streaming
 * @param {ModelToolDefinition[]} [options.tools] - Tool definitions
 * @param {number} [options.maxTokens] - Per-request output cap; overrides
 *   config.maxTokens for this call only. Never mutate (or copy-and-replace)
 *   the shared client config to express a per-call limit.
 *
 * @returns {AsyncGenerator<StreamingResponse>} Yields responses as they stream
 *
 * @throws {Error} - Provider-specific abort errors are converted into partial results
 * @throws {APIError} - Network, authentication, or API errors
 * @throws {Error} - Other unexpected errors during streaming
 *
 * @example
 * ```typescript
 * const llmClient = createLLMClient();
 * const messages = [{ role: 'user', content: 'Hello' }];
 *
 * for await (const response of streamResponse(llmClient, messages)) {
 *   console.log(response.messageSnapshot.content); // Real-time display
 *
 *   if (response.isComplete) {
 *     console.log('Tokens:', response.tokenUsage?.totalTokens);
 *     if (response.parsedToolCalls) {
 *       // Handle tool calls
 *     }
 *   }
 * }
 * ```
 */

export async function* streamResponse(
  llmClient: LLMClientInstance,
  messages: readonly ModelMessage[],
  options?: {
    preparedSettings?: PreparedRequestSettings;
    /**
     * Awaited before each attempt opens; a rejection fails the request with
     * `ModelObservationError` instead of sending it.
     */
    beforeRequestAttempt?: (request: ModelRequestAttempt) => Promise<void>;
    /**
     * Awaited for each start, first-text and end transition. The same
     * observations are also yielded on the stream as `requestObservation`.
     */
    onRequestObservation?: (
      observation: ModelRequestObservation,
    ) => Promise<void>;
    retry?: Partial<ProviderRetryPolicy>;
    /** Opts agent steps into whole-step retry and carries their used budget. */
    priorFailedAttempts?: number;
    idleTimeoutMs?: number;
    signal?: AbortSignal;
    tools?: readonly ModelToolDefinition[];
    maxTokens?: number;
    purpose?: LLMRequestPurpose;
    sessionId?: string;
    contextScopeId?: string;
    reasoning?: ReasoningConfig | ReasoningIntent;
  },
): AsyncGenerator<StreamingResponse, void, unknown> {
  const { provider, config } = llmClient;
  const {
    retry,
    priorFailedAttempts,
    signal: callerSignal,
    tools,
    maxTokens,
    purpose,
    sessionId,
    contextScopeId,
  } = options ?? {};
  const retryPolicy = resolveProviderRetryPolicy(retry);
  const agentStep = purpose === "agent-step";
  const allowStepRetry = agentStep && priorFailedAttempts !== undefined;
  const idleTimeoutMs = validateStreamIdleTimeoutMs(
    options?.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  );
  const requestMaxTokens =
    validateRequestMaxTokens(maxTokens) ??
    options?.preparedSettings?.maxTokens ??
    config.maxTokens;
  const snapshot = options?.reasoning;
  const reasoning =
    options?.preparedSettings?.reasoning ??
    resolveRequestReasoning({
      ...config,
      maxTokens: requestMaxTokens,
      ...(snapshot && "explicit" in snapshot
        ? { reasoning: snapshot }
        : { override: snapshot }),
      purpose,
    });
  const promptCache = resolvePromptCacheRequest({
    baseUrl: config.baseUrl,
    interfaceProvider: config.interfaceProvider,
    policy: config.promptCache ?? "auto",
    provider: config.provider,
    messages,
    ...(purpose === undefined ? {} : { purpose }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(contextScopeId === undefined ? {} : { contextScopeId }),
  });

  let failedAttempts = agentStep ? (priorFailedAttempts ?? 0) : 0;

  for (;;) {
    if (callerSignal?.aborted) {
      yield buildAbortResponse({
        accumulatedContent: "",
        accumulatedReasoning: "",
        accumulatedToolCalls: new Map(),
        rawFinishReason: undefined,
        tokenUsage: null,
      });
      return;
    }
    // Attempts are recorded only when the caller observes them.
    const observed =
      options?.beforeRequestAttempt !== undefined ||
      options?.onRequestObservation !== undefined;
    const controller = new AbortController();
    const signal = callerSignal
      ? observed
        ? AbortSignal.any([callerSignal, controller.signal])
        : callerSignal
      : controller.signal;
    const watchdog = createIdleWatchdog({ signal, timeoutMs: idleTimeoutMs });
    // Every provider retry is a new attempt. Keeping this state inside the
    // loop prevents usage, reasoning, finish state, and partial tool calls
    // from a failed attempt leaking into the replacement stream.
    let accumulatedContent = "";
    let accumulatedReasoning = "";
    const accumulatedToolCalls = new Map<number, AccumulatedToolCall>();
    let finishReason: ModelFinishReason | null = null;
    let rawFinishReason: string | undefined;
    let tokenUsage: TokenUsage | null = null;
    let nativeOutput: NativeOutput | undefined;
    let reasoningTokens: number | undefined;
    let validatingProtocol = false;

    const requestRecord: ModelRequestAttempt | undefined = observed
      ? {
          requestId: randomUUID(),
          attempt: failedAttempts + 1,
          startedAt: 0,
          outcome: "running",
        }
      : undefined;
    const observer = new RequestAttemptObserver(
      requestRecord,
      async (fact) => {
        await options?.onRequestObservation?.(fact);
      },
      signal,
    );
    let iterator:
      | AsyncIterator<
          import("../providers/types.js").InterfaceProviderStreamEvent
        >
      | undefined;
    let exhausted = false;
    let finalized = false;
    let iteratorClosed = false;
    const closeDetached = (target: typeof iterator): void => {
      if (!target?.return) return;
      // Neither a synchronous throw nor an uncooperative return may hold up exit.
      void Promise.resolve()
        .then(() => target.return?.())
        .catch(() => undefined);
    };
    const closeIterator = (): void => {
      if (iteratorClosed) return;
      iteratorClosed = true;
      closeDetached(iterator);
    };
    const retired = (): boolean =>
      signal.aborted || finalized || watchdog.expired();
    const nextEvent = (): ReturnType<typeof observer.next> => {
      const target = iterator;
      return observer.next(
        target && {
          // Guard raw reads before observer side effects: late chunks cannot
          // change first-text timing or enqueue durable observations.
          next: () => watchdog.next(target),
        },
      );
    };
    try {
      const beforeRequestAttempt = options?.beforeRequestAttempt;
      if (beforeRequestAttempt && requestRecord) {
        const admission = await observer.receive(
          Promise.resolve()
            .then(() => beforeRequestAttempt(requestRecord))
            .catch((error: unknown) => ({ error })),
        );
        if (admission && "error" in admission) {
          if (signal.aborted) throw signal.reason;
          throw new ModelObservationError(admission.error);
        }
        if (signal.aborted) throw signal.reason;
      }
      if (provider.streamStart !== "iterator") observer.start();
      const opening = provider.streamResponse({
        model: options?.preparedSettings?.model ?? config.model,
        messages,
        ...(options?.preparedSettings?.conversationProjection
          ? {
              conversationProjection:
                options.preparedSettings.conversationProjection,
            }
          : {}),
        ...((options?.preparedSettings ?? config).temperature === undefined
          ? {}
          : { temperature: (options?.preparedSettings ?? config).temperature }),
        reasoning,
        maxTokens: requestMaxTokens,
        tools,
        signal: watchdog.providerSignal,
        onActivity: () => {
          watchdog.pulse();
        },
        ...(purpose === undefined ? {} : { purpose }),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(contextScopeId === undefined ? {} : { contextScopeId }),
        promptCache,
      });
      // Keep late cleanup attached to the raw opening, even after its guarded
      // wait expires. In particular, retry backoff runs BEFORE finally.
      const openedIterator = opening.then((stream) => {
        const target = stream[Symbol.asyncIterator]();
        if (retired()) {
          closeDetached(target);
          throw (
            watchdog.providerSignal.reason ?? new Error("Request finalized")
          );
        }
        return target;
      });
      // Opening and first read are separate waits. Attach the receiver before
      // awaiting persistence so eager errors cannot become unhandled rejections.
      const first = observer.receive(
        watchdog
          .wait(openedIterator)
          .then((target) => {
            if (retired()) {
              closeDetached(target);
              throw (
                watchdog.providerSignal.reason ?? new Error("Request finalized")
              );
            }
            iterator = target;
            if (provider.streamStart === "iterator") observer.start();
            return nextEvent();
          })
          .catch((error: unknown) => {
            observer.receivedError();
            return { error };
          }),
      );
      if (provider.streamStart === "iterator")
        await observer.waitStarted(first);
      await observer.flush();
      for (const fact of observer.drain())
        yield {
          messageSnapshot: { content: null },
          isComplete: false,
          requestObservation: fact,
        };
      let next = await first;
      for (;;) {
        await observer.flush();
        for (const fact of observer.drain())
          yield {
            messageSnapshot: { content: null },
            isComplete: false,
            requestObservation: fact,
          };
        if ("error" in next) throw next.error;
        if (next.done) {
          exhausted = true;
          break;
        }
        const event = next.value;
        const finish = event.finishReason;
        if (event.nativeOutput !== undefined) {
          validatingProtocol = true;
          nativeOutput = NativeOutputSchema.parse(event.nativeOutput);
          validatingProtocol = false;
        }
        if (
          event.tokenUsage !== undefined ||
          event.reasoningTokens !== undefined
        )
          reasoningTokens =
            event.tokenUsage?.reasoningTokens ?? event.reasoningTokens;

        // Update finish reason when stream ends
        if (finish) {
          finishReason = finish;
        }
        if (event.rawFinishReason) {
          rawFinishReason = event.rawFinishReason;
        }

        // Capture token usage (typically only in last chunk)
        if (event.tokenUsage) {
          tokenUsage = event.tokenUsage;
          observer.setUsage(tokenUsage);
        }

        // Anthropic reports cache accounting in message_start. Retain it for
        // the eventual terminal response, but do not expose an attempt-local
        // usage-only frame that may later be discarded by a safe retry.
        if (isUsageOnlyEvent(event)) {
          next = await nextEvent();
          continue;
        }

        // Accumulate text content
        if (event.textDelta) {
          accumulatedContent += event.textDelta;
        }

        if (event.reasoningTextDelta) {
          accumulatedReasoning += event.reasoningTextDelta;
        }

        // Accumulate tool call fragments
        if (event.toolCallDeltas) {
          for (const delta of event.toolCallDeltas)
            appendToolCallDelta(accumulatedToolCalls, delta);
        }

        // Build complete message from accumulated state
        const messageSnapshot = buildCompleteMessage(
          accumulatedContent,
          accumulatedToolCalls,
        );

        // Parsing and replay publication require successful stream exhaustion.
        yield {
          messageSnapshot,
          isComplete: false,
          finishReason: finishReason ?? undefined,
          reasoningText:
            accumulatedReasoning === "" ? undefined : accumulatedReasoning,
          reasoningTextDelta: event.reasoningTextDelta,
          rawFinishReason,
          tokenUsage:
            tokenUsage === null ? undefined : toStreamingTokenUsage(tokenUsage),
        };
        next = await nextEvent();
      }
      if (signal.aborted) {
        observer.end("aborted");
        await observer.flush();
        for (const fact of observer.drain())
          yield {
            messageSnapshot: { content: null },
            isComplete: false,
            requestObservation: fact,
          };
        yield buildAbortResponse({
          accumulatedContent,
          accumulatedReasoning,
          accumulatedToolCalls,
          rawFinishReason,
          tokenUsage,
        });
        return;
      }
      if (finishReason === null) {
        throw new ProviderStreamInterruptedError(
          new ProviderStreamEofError(),
          "eof",
        );
      }
      validatingProtocol = true;
      const parsedToolCalls =
        finishReason !== "length" &&
        finishReason !== "content_filter" &&
        accumulatedToolCalls.size > 0
          ? parseToolCalls(accumulatedToolCalls)
          : undefined;
      const messageSnapshot = buildCompleteMessage(
        accumulatedContent,
        accumulatedToolCalls,
      );
      const modelState =
        nativeOutput &&
        finishReason !== "length" &&
        finishReason !== "content_filter"
          ? ModelStateSchema.parse({
              version: 1,
              origin: {
                provider: config.provider,
                model: options?.preparedSettings?.model ?? config.model,
                protocol: config.interfaceProvider,
                endpoint: config.baseUrl,
              },
              output:
                nativeOutput.protocol === "openai-responses"
                  ? {
                      ...nativeOutput,
                      items: nativeOutput.items.map((item) =>
                        item.type === "function_call"
                          ? {
                              ...item,
                              arguments: parseToolArguments(item.arguments)
                                .replayJson,
                            }
                          : item,
                      ),
                    }
                  : nativeOutput,
              estimate:
                reasoningTokens !== undefined
                  ? { tokens: reasoningTokens, source: "reasoning" }
                  : tokenUsage !== null
                    ? { tokens: tokenUsage.outputTokens, source: "output" }
                    : { tokens: requestMaxTokens, source: "limit" },
            })
          : undefined;
      if (modelState) {
        validateNativeProjection(
          {
            role: "assistant",
            content: accumulatedContent || null,
            toolCalls: parsedToolCalls?.map((call) => ({
              callId: call.callId,
              name: call.name,
              argumentsJson: JSON.stringify(call.arguments),
            })),
          },
          modelState.output,
        );
      }
      validatingProtocol = false;
      observer.end("success");
      await observer.flush();
      for (const fact of observer.drain())
        yield {
          messageSnapshot: { content: null },
          isComplete: false,
          requestObservation: fact,
        };
      yield {
        messageSnapshot,
        parsedToolCalls,
        modelState,
        isComplete: true,
        finishReason,
        reasoningText: accumulatedReasoning || undefined,
        rawFinishReason,
        streamStopReason: "provider_finished",
        tokenUsage:
          tokenUsage === null ? undefined : toStreamingTokenUsage(tokenUsage),
      };
      return;
    } catch (caughtError) {
      let error: unknown = caughtError;
      let delayMs: number | undefined;
      let reason: string | undefined;
      // Decide once before sealing the end fact. Defer terminal errors until
      // persistence completes so observation failures and cancellation keep
      // their existing precedence.
      try {
        if (
          caughtError instanceof ModelObservationError ||
          caughtError instanceof ModelRequestValidationError ||
          caughtError instanceof ToolCallParseError ||
          signal.aborted
        )
          throw caughtError;

        // SDKs may translate our timeout abort into their own AbortError.
        // Preserve the watchdog cause without retrying caller cancellation.
        error = watchdog.expired()
          ? watchdog.providerSignal.reason
          : caughtError;
        if (provider.isAbortError(error)) {
          throw annotatePromptCacheError(
            new ProviderStreamInterruptedError(error, "provider_abort"),
            promptCache.strategy,
          );
        }
        if (error instanceof ProviderStreamEofError) {
          error = new ProviderStreamInterruptedError(error, "eof");
        }
        if (
          error instanceof ProviderStreamInterruptedError &&
          (!agentStep || error.source !== "eof")
        )
          throw error;
        if (validatingProtocol) {
          throw new ProviderStreamInterruptedError(error, "protocol");
        }

        // Legacy callers treated explicit Responses failure events as opaque.
        // Keep their retry and context-trimming decisions while retaining diagnostics.
        if (!agentStep && error instanceof ProviderStreamFailureError)
          error = new ProviderRequestError(error);
        // Lifecycle owns the single forced-compaction retry, including an
        // overflowing attempt that emitted a provisional completion already.
        // Do not turn that explicit provider error into a transport failure.
        if (isContextOverflowError(error)) throw error;
        // Summaries have not executed tools or committed their partial output.
        // Preserve SDK transport identity for Context's single remaining retry.
        if (purpose === "context-summary" && isProviderTransportError(error)) {
          throw new ProviderStreamInterruptedError(error, "transport");
        }

        const hasOutput =
          accumulatedContent !== "" ||
          accumulatedReasoning !== "" ||
          accumulatedToolCalls.size > 0 ||
          (!agentStep &&
            (finishReason !== null || rawFinishReason !== undefined));
        const stepFailure = agentStep
          ? agentStepRetry(error, hasOutput)
          : undefined;
        const retryable = agentStep
          ? stepFailure !== undefined
          : isRetryableProviderError(error);
        let interrupted: ProviderStreamInterruptedError | undefined;
        if (hasOutput) {
          const source = agentStep
            ? stepFailure?.source
            : isProviderTransportError(error)
              ? "transport"
              : undefined;
          interrupted =
            error instanceof ProviderStreamInterruptedError
              ? error
              : new ProviderStreamInterruptedError(error, source);
          if (!allowStepRetry)
            throw annotatePromptCacheError(interrupted, promptCache.strategy);
        }
        const failure = interrupted ?? error;
        if (!retryable)
          throw annotatePromptCacheError(failure, promptCache.strategy);
        if (failedAttempts >= retryPolicy.maxRetriesPerStep) {
          throw annotatePromptCacheError(
            new ProviderRetryExhaustedError(
              annotatePromptCacheError(failure, promptCache.strategy),
              failedAttempts,
            ),
            promptCache.strategy,
          );
        }

        failedAttempts += 1;
        reason = stepFailure?.reason;
        delayMs = nextRetryDelayMs({
          attempt: failedAttempts,
          error,
          policy: retryPolicy,
        });
        if (interrupted) {
          error = annotatePromptCacheError(
            new ProviderStreamInterruptedError(
              interrupted.cause,
              interrupted.source,
              { delayMs },
            ),
            promptCache.strategy,
          );
        }
      } catch (terminalError) {
        error = terminalError;
      }
      let detail = providerErrorDetail(error);
      if (
        detail === undefined &&
        delayMs === undefined &&
        !signal.aborted &&
        !(caughtError instanceof ModelObservationError) &&
        !(caughtError instanceof ModelRequestValidationError) &&
        !(caughtError instanceof ToolCallParseError) &&
        !isContextOverflowError(error)
      ) {
        // The retry decision is already final. Keep provider provenance for
        // untyped adapter failures without changing retry eligibility.
        error = annotatePromptCacheError(
          new ProviderRequestError(caughtError),
          promptCache.strategy,
        );
        detail = providerErrorDetail(error);
      }
      observer.end(
        signal.aborted ? "aborted" : "error",
        delayMs === undefined ? undefined : true,
        detail === undefined
          ? undefined
          : {
              kind: detail.kind,
              statusCode: detail.statusCode,
              upstreamCode: detail.upstreamCode,
              upstreamType: detail.upstreamType,
              upstreamReason: detail.upstreamReason,
              upstreamId: detail.upstreamId,
              networkCode: detail.networkCode,
              retryDelayMs: delayMs,
            },
      );
      await observer.flush();
      for (const fact of observer.drain())
        yield {
          messageSnapshot: { content: null },
          isComplete: false,
          requestObservation: fact,
        };
      if (caughtError instanceof ModelObservationError) throw caughtError;
      // Malformed tool arguments are a model output defect; surface them
      // as-is so consumers do not mistake them for a transport interruption.
      if (caughtError instanceof ToolCallParseError) {
        throw caughtError;
      }
      // Handle user-initiated interruption
      if (signal.aborted) {
        // Return partial results instead of throwing
        // This allows consumers to save or reuse the partial response
        yield buildAbortResponse({
          accumulatedContent,
          accumulatedReasoning,
          accumulatedToolCalls,
          rawFinishReason,
          tokenUsage,
        });

        return;
      }

      if (delayMs === undefined) {
        // A rejected input may still have a vendor usage receipt. Surface it
        // for accounting even when this caller has no request observer.
        if (agentStep && isContextOverflowError(error) && tokenUsage !== null) {
          yield {
            isComplete: false,
            messageSnapshot: { content: null },
            tokenUsage: toStreamingTokenUsage(tokenUsage),
          };
        }
        throw error;
      }
      // Notify before the backoff sleep so consumers see the retry while it
      // is happening, not after the next attempt succeeds.
      yield {
        messageSnapshot: { content: "" },
        isComplete: false,
        retry: {
          attempt: failedAttempts,
          delayMs,
          maxRetries: retryPolicy.maxRetriesPerStep,
          reason: reason ?? retryReason(error),
        },
      };
      if (error instanceof ProviderStreamInterruptedError && error.stepRetry)
        throw error;
      try {
        await sleepForRetry(delayMs, signal);
      } catch (sleepError) {
        if (sleepError instanceof RetrySleepAbortedError) {
          yield buildAbortResponse({
            accumulatedContent,
            accumulatedReasoning,
            accumulatedToolCalls,
            rawFinishReason,
            tokenUsage,
          });
          return;
        }
        throw sleepError;
      }
    } finally {
      watchdog.dispose();
      finalized = true;
      observer.end(signal.aborted ? "aborted" : "error");
      observer.close();
      if (!exhausted) controller.abort();
      if (!exhausted) closeIterator();
      await observer.flush();
    }
  }
}

function annotatePromptCacheError(error: unknown, strategy: string): unknown {
  if (strategy === "observe-only") {
    return error;
  }
  if (!(error instanceof Error)) {
    return new Error(`${String(error)} [prompt-cache strategy=${strategy}]`, {
      cause: error,
    });
  }
  const annotatedMessage = error.message.includes("prompt-cache strategy=")
    ? error.message
    : `${error.message} [prompt-cache strategy=${strategy}]`;
  if (!Object.isExtensible(error)) {
    return new Error(annotatedMessage, { cause: error });
  }
  try {
    error.message = annotatedMessage;
    Object.defineProperty(error, "promptCacheStrategy", {
      configurable: true,
      enumerable: false,
      value: strategy,
    });
    return error;
  } catch {
    return new Error(annotatedMessage, { cause: error });
  }
}

async function sleepForRetry(
  delayMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (delayMs <= 0) {
    return;
  }
  if (signal?.aborted) {
    throw new RetrySleepAbortedError(signal.reason);
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(new RetrySleepAbortedError(signal?.reason));
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
