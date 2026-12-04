import { toolParameterSchema } from "./tool-schema.js";
import { parseToolArguments } from "./tool-arguments.js";
import { sanitizeReplayToolName } from "./tool-name.js";
import { normalizeReplayToolCallIds } from "./tool-call-id.js";
import { sanitizeWirePayload } from "./sanitize-unicode.js";
import { ProviderStreamEofError } from "./stream-errors.js";
import { audioDataUrl, toolMediaLabel } from "./media-parts.js";
import { toolResultText } from "./tool-result-text.js";
import { ModelRequestValidationError } from "./request-validation-error.js";
import OpenAI, { APIUserAbortError } from "openai";
import type {
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions/completions";
import type {
  CreateInterfaceProviderOptions,
  InterfaceProviderFinishReason,
  InterfaceProviderInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  ModelMessage,
  ModelToolPart,
} from "./types.js";
import {
  nativeOutputForMessage,
  NativeOutputSchema,
  ChatReasoningIndexSchema,
  type NativeOutput,
  type ModelOrigin,
} from "./native-state.js";
import { toChatReasoningWire } from "./reasoning.js";
import { openAIClientIsolation, withoutEnvCustomHeaders } from "./sdk-env.js";
import { normalizeOpenAICompatibleUsage } from "./token-usage.js";

function mapFinishReason(
  finishReason: string | null | undefined,
): InterfaceProviderFinishReason | undefined {
  switch (finishReason) {
    case null:
    case undefined:
      return undefined;
    case "function_call":
      return "tool_calls";
    case "model_context_window_exceeded":
      return "length";
    case "stop":
    case "tool_calls":
    case "length":
    case "content_filter":
      return finishReason;
    default:
      return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function reasoningTextDeltaFromChoiceDelta(
  delta: ChatCompletionChunk.Choice["delta"],
): string | undefined {
  const extendedDelta = delta as Record<string, unknown>;
  return (
    nonEmptyString(extendedDelta.reasoning_content) ??
    nonEmptyString(extendedDelta.reasoning)
  );
}

function buildRequestParams(
  request: InterfaceProviderRequest,
  options: CreateInterfaceProviderOptions,
): ChatCompletionCreateParamsStreaming {
  type PromptCacheWireParams = ChatCompletionCreateParamsStreaming & {
    prompt_cache_key?: string;
  };
  const origin: ModelOrigin = {
    provider: options.id,
    model: request.model,
    protocol: "openai-compatible",
    endpoint: options.baseUrl,
  };
  const declaredNames = new Set(request.tools?.map((tool) => tool.name));
  const opaque = new Map<object, true>();
  const params: PromptCacheWireParams = {
    model: request.model,
    messages: projectMessages(request.messages, origin, opaque, declaredNames),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(options.id === "openai"
      ? { max_completion_tokens: request.maxTokens }
      : { max_tokens: request.maxTokens }),
    stream: true,
    stream_options: { include_usage: true },
  };

  Object.assign(params, toChatReasoningWire(request.reasoning));

  if ((request.tools?.length ?? 0) > 0) {
    params.tools = request.tools?.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: toolParameterSchema(tool.inputSchema),
      },
    }));
  }

  if (request.promptCache.strategy === "openai-keyed-implicit") {
    params.prompt_cache_key = request.promptCache.key;
  }

  return sanitizeWirePayload(params, opaque);
}

function projectMessages(
  history: readonly ModelMessage[],
  origin: ModelOrigin,
  opaque: Map<object, true>,
  declaredNames: ReadonlySet<string>,
): ChatCompletionMessageParam[] {
  const result: ChatCompletionMessageParam[] = [];
  let sidecar: ModelToolPart[] = [];
  const flush = (): void => {
    if (sidecar.length) {
      result.push(
        projectMessage(
          { role: "user", content: sidecar },
          origin,
          opaque,
          declaredNames,
        ),
      );
      sidecar = [];
    }
  };
  for (const message of normalizeReplayToolCallIds(history, origin)) {
    if (message.role !== "tool") flush();
    if (message.role === "tool" && typeof message.content !== "string") {
      const media = message.content.filter((part) => part.type !== "text");
      if (media.length) {
        const text = message.content.filter((part) => part.type === "text");
        result.push(
          projectMessage(
            { ...message, content: text.length ? text : toolResultText("") },
            origin,
            opaque,
            declaredNames,
          ),
        );
        sidecar.push(toolMediaLabel(message.callId), ...media);
        continue;
      }
    }
    result.push(projectMessage(message, origin, opaque, declaredNames));
  }
  flush();
  return result;
}

function projectMessage(
  message: ModelMessage,
  origin: ModelOrigin,
  opaque: Map<object, true>,
  declaredNames: ReadonlySet<string>,
): ChatCompletionMessageParam {
  if (
    !["system", "developer", "user", "assistant", "tool"].includes(
      message.role,
    ) ||
    "function_call" in message ||
    "tool_calls" in message ||
    "tool_call_id" in message
  ) {
    throw new Error("Unsupported legacy model message for Chat provider.");
  }
  const content = Array.isArray(message.content)
    ? message.content.map((part: ModelToolPart | object) => {
        // DashScope's compatible endpoint expects the audio MIME in a data URL.
        if (
          "type" in part &&
          part.type === "input_audio" &&
          /^dashscope(?:-[a-z0-9-]+)?\.aliyuncs\.com$/u.test(
            new URL(origin.endpoint).hostname,
          )
        ) {
          const audio = part;
          return {
            type: audio.type,
            input_audio: { ...audio.input_audio, data: audioDataUrl(audio) },
          };
        }
        return Object.fromEntries(
          Object.entries(part)
            .filter(([key]) => key !== "source")
            .map(([key, value]) => [
              key === "cacheControl" ? "cache_control" : key,
              value,
            ]),
        );
      })
    : message.content;
  if (message.role === "tool")
    return {
      role: "tool",
      tool_call_id: message.callId,
      content: typeof content === "string" ? toolResultText(content) : content,
    } as ChatCompletionMessageParam;
  const common = {
    role: message.role,
    ...(content === undefined ? {} : { content }),
    ...(message.name === undefined ? {} : { name: message.name }),
  };
  if (message.role !== "assistant") return common as ChatCompletionMessageParam;
  for (const call of message.toolCalls ?? []) {
    if ("type" in call || "custom" in call || "function" in call)
      throw new Error("Unsupported legacy tool call for Chat provider.");
  }
  const native = nativeOutputForMessage(message, origin);
  if (native?.protocol === "openai-compatible") {
    for (const detail of native.reasoningDetails ?? []) {
      if (
        detail.type === "reasoning.encrypted" ||
        (detail.type === "reasoning.text" && detail.signature)
      ) {
        opaque.set(detail, true);
      }
    }
  }
  const nativeReasoning =
    native?.protocol === "openai-compatible"
      ? {
          ...(native.reasoningText === undefined
            ? {}
            : {
                [native.reasoningField ?? "reasoning_content"]:
                  native.reasoningText,
              }),
          ...(native.reasoningDetails === undefined
            ? {}
            : { reasoning_details: native.reasoningDetails }),
        }
      : undefined;
  return {
    ...common,
    ...(message.toolCalls === undefined
      ? {}
      : {
          tool_calls: message.toolCalls.map((call) => ({
            id: call.callId,
            type: "function",
            function: {
              name: sanitizeReplayToolName(call.name, declaredNames),
              arguments: parseToolArguments(call.argumentsJson).replayJson,
            },
          })),
        }),
    ...(nativeReasoning ??
      (message.modelState !== undefined || message.reasoningText === undefined
        ? {}
        : { reasoning_content: message.reasoningText })),
    ...(message.refusal === undefined ? {} : { refusal: message.refusal }),
    ...(message.audio === undefined ? {} : { audio: message.audio }),
  } as ChatCompletionMessageParam;
}

function buildStreamEvent(
  chunk: ChatCompletionChunk,
  report: NonNullable<CreateInterfaceProviderOptions["tokenUsageReporter"]>,
): InterfaceProviderStreamEvent | null {
  const tokenUsage = normalizeOpenAICompatibleUsage(chunk.usage, report);
  const reasoningTokens = tokenUsage?.reasoningTokens;
  if (chunk.choices.length === 0) {
    return tokenUsage || reasoningTokens !== undefined
      ? {
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        }
      : null;
  }

  const choice = chunk.choices[0];
  const mappedToolCallDeltas = choice.delta.tool_calls?.map((toolCall) => ({
    index:
      Number.isSafeInteger(toolCall.index) && toolCall.index >= 0
        ? toolCall.index
        : undefined,
    id: toolCall.id,
    name: toolCall.function?.name,
    argumentsDelta: toolCall.function?.arguments,
  }));
  const toolCallDeltas =
    mappedToolCallDeltas && mappedToolCallDeltas.length > 0
      ? mappedToolCallDeltas
      : undefined;
  const textDelta = nonEmptyString(choice.delta.content);
  const reasoningTextDelta = reasoningTextDeltaFromChoiceDelta(choice.delta);
  const finishReason = mapFinishReason(choice.finish_reason);
  const event: InterfaceProviderStreamEvent = {
    ...(textDelta === undefined ? {} : { textDelta }),
    ...(reasoningTextDelta === undefined ? {} : { reasoningTextDelta }),
    ...(toolCallDeltas === undefined ? {} : { toolCallDeltas }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(choice.finish_reason === null
      ? {}
      : { rawFinishReason: choice.finish_reason }),
    ...(tokenUsage === undefined ? {} : { tokenUsage }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };

  if (
    !event.textDelta &&
    !event.reasoningTextDelta &&
    (!event.toolCallDeltas || event.toolCallDeltas.length === 0) &&
    !event.finishReason &&
    !event.rawFinishReason &&
    !event.tokenUsage &&
    event.reasoningTokens === undefined
  ) {
    return null;
  }

  return event;
}

function isUsageOnlyEvent(event: InterfaceProviderStreamEvent): boolean {
  return (
    (event.tokenUsage !== undefined || event.reasoningTokens !== undefined) &&
    event.textDelta === undefined &&
    event.reasoningTextDelta === undefined &&
    event.finishReason === undefined &&
    event.rawFinishReason === undefined &&
    (event.toolCallDeltas === undefined || event.toolCallDeltas.length === 0)
  );
}

class ChatNativeAccumulator {
  private text = "";
  private field: "reasoning_content" | "reasoning" | undefined;
  private readonly details = new Map<string, Record<string, unknown>>();
  private finish: InterfaceProviderFinishReason | undefined;

  update(chunk: ChatCompletionChunk): void {
    if (chunk.choices.length === 0) return;
    const choice = chunk.choices[0];
    if (
      this.finish !== undefined &&
      ((choice.finish_reason ?? null) !== null ||
        Object.values(choice.delta).some(
          (value) =>
            value !== null &&
            value !== undefined &&
            value !== "" &&
            !(Array.isArray(value) && value.length === 0),
        ))
    )
      throw new Error("Chat output after finish reason.");
    this.finish = mapFinishReason(choice.finish_reason) ?? this.finish;
    const delta = choice.delta as Record<string, unknown>;
    const content = nonEmptyString(delta.reasoning_content);
    const reasoning = nonEmptyString(delta.reasoning);
    if (
      content !== undefined &&
      reasoning !== undefined &&
      content !== reasoning
    )
      throw new Error("Conflicting Chat reasoning text fields.");
    const text = content ?? reasoning;
    if (text !== undefined) {
      const field = content !== undefined ? "reasoning_content" : "reasoning";
      if (this.field !== undefined && this.field !== field)
        throw new Error("Conflicting Chat reasoning field during stream.");
      this.field = field;
      this.text += text;
    }
    if (
      delta.reasoning_details === undefined ||
      delta.reasoning_details === null
    )
      return;
    if (!Array.isArray(delta.reasoning_details))
      throw new Error("Invalid Chat reasoning details.");
    for (const raw of delta.reasoning_details as unknown[]) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("Invalid Chat reasoning detail.");
      const detail = raw as Record<string, unknown>;
      const allowed = [
        "type",
        "id",
        "format",
        "index",
        "text",
        "summary",
        "signature",
        "data",
      ];
      if (Object.keys(detail).some((key) => !allowed.includes(key)))
        throw new Error("Unsupported Chat reasoning detail field.");
      const parsedIndex = ChatReasoningIndexSchema.optional().safeParse(
        detail.index,
      );
      if (!parsedIndex.success)
        throw new Error("Invalid Chat reasoning detail index.");
      if (detail.type !== undefined && typeof detail.type !== "string")
        throw new Error("Invalid Chat reasoning detail type.");
      // A Responses reasoning item can have both a summary and encrypted
      // detail at the same index. They are separate ordered replay entries.
      let key: string;
      if (parsedIndex.data !== undefined) {
        const prefix = `index:${String(parsedIndex.data)}:`;
        if (detail.type === undefined) {
          const candidates = [...this.details.keys()].filter((candidate) =>
            candidate.startsWith(prefix),
          );
          if (candidates.length !== 1)
            throw new Error("Ambiguous Chat reasoning detail delta.");
          key = candidates[0];
        } else key = `${prefix}${detail.type}`;
      } else {
        const matchingId =
          typeof detail.id === "string"
            ? [...this.details.entries()].filter(
                ([, item]) =>
                  item.id === detail.id &&
                  (detail.type === undefined || item.type === detail.type),
              )
            : [];
        if (matchingId.length > 1)
          throw new Error("Ambiguous Chat reasoning detail identity.");
        key =
          matchingId[0]?.[0] ??
          (typeof detail.id === "string"
            ? `id:${detail.id}:${String(detail.type)}`
            : `anonymous:${String(this.details.size)}`);
      }
      const existing = this.details.get(key);
      if (!existing) {
        if (
          ![
            "reasoning.text",
            "reasoning.summary",
            "reasoning.encrypted",
          ].includes(String(detail.type))
        )
          throw new Error("Unsupported Chat reasoning detail type.");
        if (
          typeof detail.id === "string" &&
          [...this.details.values()].some(
            (item) => item.id === detail.id && item.type === detail.type,
          )
        )
          throw new Error("Conflicting Chat reasoning detail index.");
        this.details.set(key, { ...detail });
        continue;
      }
      if (
        typeof detail.id === "string" &&
        [...this.details.entries()].some(
          ([otherKey, item]) =>
            otherKey !== key &&
            item.id === detail.id &&
            item.type === existing.type,
        )
      )
        throw new Error("Conflicting Chat reasoning detail identity.");
      for (const [field, value] of Object.entries(detail)) {
        if (value === undefined) continue;
        if (["text", "summary", "data"].includes(field)) {
          if (typeof value !== "string")
            throw new Error("Invalid Chat reasoning detail payload.");
          if (
            existing[field] !== undefined &&
            typeof existing[field] !== "string"
          )
            throw new Error("Conflicting Chat reasoning detail payload.");
          existing[field] = (existing[field] ?? "") + value;
        } else {
          if (
            existing[field] !== undefined &&
            existing[field] !== null &&
            value !== null &&
            existing[field] !== value
          )
            throw new Error(
              "Conflicting Chat reasoning detail identity or signature.",
            );
          if (value !== null || existing[field] === undefined)
            existing[field] = value;
        }
      }
    }
  }

  finalize(): NativeOutput | undefined {
    if (this.field === undefined && this.details.size === 0) return;
    if (this.finish === undefined)
      throw new ProviderStreamEofError(
        "Incomplete Chat native reasoning stream.",
      );
    if (this.finish === "length" || this.finish === "content_filter") return;
    for (const detail of this.details.values()) {
      const payloadFields =
        detail.type === "reasoning.text"
          ? ["text", "signature"]
          : detail.type === "reasoning.summary"
            ? ["summary"]
            : ["data"];
      const allowed = ["type", "id", "format", "index", ...payloadFields];
      if (Object.keys(detail).some((key) => !allowed.includes(key)))
        throw new Error("Unsupported fields for Chat reasoning detail type.");
    }
    return NativeOutputSchema.parse({
      protocol: "openai-compatible",
      ...(this.field === undefined
        ? {}
        : { reasoningText: this.text, reasoningField: this.field }),
      ...(this.details.size === 0
        ? {}
        : { reasoningDetails: [...this.details.values()] }),
    });
  }
}

export function createOpenAICompatibleProvider(
  options: CreateInterfaceProviderOptions,
): InterfaceProviderInstance<OpenAI> {
  const reportTokenUsage =
    options.tokenUsageReporter ?? ((_diagnostic): void => undefined);
  const client = withoutEnvCustomHeaders(
    "OPENAI_CUSTOM_HEADERS",
    () =>
      new OpenAI({
        apiKey: options.apiKey,
        baseURL: options.baseUrl,
        ...openAIClientIsolation(),
        maxRetries: 0,
      }),
  );

  return {
    id: options.id,
    kind: "openai-compatible",
    client,
    async streamResponse(
      request: InterfaceProviderRequest,
    ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
      let params: ReturnType<typeof buildRequestParams>;
      try {
        params = buildRequestParams(request, options);
      } catch (error) {
        throw new ModelRequestValidationError(error);
      }
      const stream = await client.chat.completions.create(params, {
        signal: request.signal,
      });

      return (async function* (): AsyncGenerator<
        InterfaceProviderStreamEvent,
        void,
        unknown
      > {
        let pendingTerminalEvent: InterfaceProviderStreamEvent | null = null;
        const native = new ChatNativeAccumulator();

        for await (const chunk of stream) {
          request.onActivity?.();
          native.update(chunk);
          const event = buildStreamEvent(chunk, reportTokenUsage);
          if (event) {
            if (pendingTerminalEvent) {
              if (isUsageOnlyEvent(event)) {
                const terminalEvent: InterfaceProviderStreamEvent =
                  pendingTerminalEvent;
                pendingTerminalEvent = {
                  ...terminalEvent,
                  ...(event.tokenUsage === undefined
                    ? {}
                    : {
                        tokenUsage: event.tokenUsage,
                        reasoningTokens: event.tokenUsage.reasoningTokens,
                      }),
                };
                continue;
              }
              yield pendingTerminalEvent;
              pendingTerminalEvent = null;
            }

            if (event.finishReason !== undefined) {
              pendingTerminalEvent = event;
              continue;
            }

            yield event;
          }
        }

        const nativeOutput = native.finalize();
        if (pendingTerminalEvent) {
          yield {
            ...pendingTerminalEvent,
            ...(nativeOutput === undefined ? {} : { nativeOutput }),
          };
        } else if (nativeOutput) {
          yield { nativeOutput };
        }
      })();
    },
    isAbortError(error: unknown): boolean {
      return error instanceof APIUserAbortError;
    },
  };
}
