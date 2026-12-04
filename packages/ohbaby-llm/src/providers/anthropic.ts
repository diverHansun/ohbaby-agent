import { toolParameterSchema } from "./tool-schema.js";
import { parseToolArguments } from "./tool-arguments.js";
import { sanitizeReplayToolName } from "./tool-name.js";
import { normalizeReplayToolCallIds } from "./tool-call-id.js";
import { sanitizeWirePayload } from "./sanitize-unicode.js";
import { ProviderStreamEofError } from "./stream-errors.js";
import { isDeepStrictEqual } from "node:util";
import { toolMediaLabel } from "./media-parts.js";
import { toolResultText } from "./tool-result-text.js";
import { ModelRequestValidationError } from "./request-validation-error.js";
import Anthropic from "@anthropic-ai/sdk";
import { APIUserAbortError } from "@anthropic-ai/sdk/error";
import type {
  ContentBlockParam,
  MessageCreateParams,
  MessageParam,
  RawMessageStreamEvent as StableStreamEvent,
  TextBlockParam,
  Tool,
  ToolResultBlockParam,
  ImageBlockParam,
  Base64ImageSource,
  ToolUseBlockParam,
} from "@anthropic-ai/sdk/resources/messages";
import type {
  BetaRawMessageStreamEvent,
  BetaSystemMessageOutputConfig,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import {
  indexConversationUpdates,
  conversationUpdateCapabilitiesFor,
} from "./conversation-updates.js";
import { isReasoningEffort } from "../config/validation.js";
import {
  nativeOutputForMessage,
  type NativeAnthropicBlock,
  type ModelOrigin,
} from "./native-state.js";
import type {
  ConversationUpdate,
  ModelMessage,
  ModelMediaPart,
} from "./types.js";
import type {
  CreateInterfaceProviderOptions,
  InterfaceProviderFinishReason,
  InterfaceProviderInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "./types.js";
import { toAnthropicReasoningWire } from "./reasoning.js";
import { withoutEnvCustomHeaders } from "./sdk-env.js";
import { createAnthropicUsageAccumulator } from "./token-usage.js";

type RawMessageStreamEvent = StableStreamEvent | BetaRawMessageStreamEvent;

interface ConvertedAnthropicMessages {
  messages: MessageParam[];
  system?: string | TextBlockParam[];
}

function mapStopReason(
  stopReason: string | null | undefined,
): InterfaceProviderFinishReason | undefined {
  switch (stopReason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    // Keep the shared finish-reason enum compact while preserving the
    // original provider value via InterfaceProviderStreamEvent.rawFinishReason.
    case "pause_turn":
      return "stop";
    default:
      return undefined;
  }
}

function isTextPart(part: unknown): part is { type: string; text: string } {
  return (
    !!part &&
    typeof part === "object" &&
    "text" in part &&
    typeof part.text === "string"
  );
}

function normalizeTextBlocks(
  content: unknown,
  context: string,
): string | TextBlockParam[] {
  if (typeof content === "string") {
    return content;
  }

  if (content === null || content === undefined) {
    return "";
  }

  if (!Array.isArray(content)) {
    throw new Error(`Unsupported ${context} content for Anthropic provider.`);
  }

  const textParts = content.filter(isTextPart);
  if (textParts.length === 0) {
    throw new Error(`Unsupported ${context} content for Anthropic provider.`);
  }
  const textBlocks = textParts
    .filter((part) => part.text !== "")
    .map((part) => ({ type: "text" as const, text: part.text }));

  return textBlocks.length > 1 ? textBlocks : (textBlocks[0]?.text ?? "");
}

type MediaSource =
  | { type: "url"; url: string }
  | { type: "base64"; media_type: string; data: string };

function mediaSource(url: string): MediaSource {
  if (!url.startsWith("data:")) return { type: "url", url };
  const end = url.indexOf(",");
  const header = url.slice(5, end);
  if (end < 0 || !header.endsWith(";base64"))
    throw new Error("Expected a base64 media data URL for Anthropic provider.");
  return {
    type: "base64",
    media_type: header.slice(0, -7),
    data: url.slice(end + 1),
  };
}

function imageBlock(
  part: Extract<ModelMediaPart, { type: "image_url" }>,
): ImageBlockParam {
  const source = mediaSource(part.image_url.url);
  if (source.type === "url") return { type: "image", source };
  return {
    type: "image",
    source: {
      ...source,
      media_type: source.media_type as Base64ImageSource["media_type"],
    },
  };
}

function extendedBlock(
  part: Exclude<ModelMediaPart, { type: "image_url" }>,
): ContentBlockParam {
  // Audio and video are provider extensions to the Messages wire format.
  const block =
    part.type === "video_url"
      ? { type: "video", source: mediaSource(part.video_url.url) }
      : {
          type: "audio",
          source: {
            type: "base64",
            media_type:
              part.input_audio.format === "mp3" ? "audio/mpeg" : "audio/wav",
            data: part.input_audio.data,
          },
        };
  return block as ContentBlockParam;
}

function userContent(
  content: Extract<ModelMessage, { role: "user" }>["content"],
): string | ContentBlockParam[] {
  if (
    typeof content === "string" ||
    !content.some(
      (p) =>
        p.type === "image_url" ||
        p.type === "input_audio" ||
        p.type === "video_url",
    )
  )
    return normalizeTextBlocks(content, "user message");
  const blocks: ContentBlockParam[] = [];
  for (const part of content) {
    if (part.type === "image_url") blocks.push(imageBlock(part));
    else if (part.type === "input_audio" || part.type === "video_url")
      blocks.push(extendedBlock(part));
    else if (part.type === "text" && part.text)
      blocks.push({ type: "text", text: part.text });
  }
  return blocks;
}

function toolContent(
  message: Extract<ModelMessage, { role: "tool" }>,
  sidecar: ContentBlockParam[],
): ToolResultBlockParam["content"] {
  if (typeof message.content === "string")
    return toolResultText(message.content);
  const native: (TextBlockParam | ImageBlockParam)[] = [];
  const extensions: ContentBlockParam[] = [];
  for (const part of message.content) {
    if (part.type === "image_url") native.push(imageBlock(part));
    else if (part.type === "text") {
      if (part.text) native.push({ type: "text", text: part.text });
    } else extensions.push(extendedBlock(part));
  }
  const label = toolMediaLabel(message.callId);
  if (extensions.length) sidecar.push(label, ...extensions);
  if (native.every((block) => block.type === "text"))
    return toolResultText(native.map((block) => block.text).join(""));
  return [label, ...native];
}

function convertAssistantContent(
  message: Extract<ModelMessage, { role: "assistant" }>,
  origin: ModelOrigin,
  declaredNames: ReadonlySet<string>,
): string | ContentBlockParam[] {
  const output = nativeOutputForMessage(message, origin);
  if (output?.protocol === "anthropic") {
    return output.items
      .filter((block) => block.type !== "text" || block.text !== "")
      .map((block) =>
        block.type === "tool_use"
          ? {
              ...block,
              name: sanitizeReplayToolName(block.name, declaredNames),
            }
          : block,
      );
  }
  const blocks: (TextBlockParam | ToolUseBlockParam)[] = [];
  const textContent = normalizeTextBlocks(message.content, "assistant message");

  if (typeof textContent === "string") {
    if (textContent) {
      blocks.push({
        type: "text",
        text: textContent,
      });
    }
  } else {
    blocks.push(...textContent);
  }

  for (const toolCall of message.toolCalls ?? []) {
    if ("type" in toolCall || "custom" in toolCall || "function" in toolCall)
      throw new Error("Unsupported legacy tool call for Anthropic provider.");

    blocks.push({
      type: "tool_use",
      id: toolCall.callId,
      name: sanitizeReplayToolName(toolCall.name, declaredNames),
      input: parseToolArguments(toolCall.argumentsJson).input,
    });
  }

  if (blocks.length === 0) {
    return "";
  }

  return blocks.length === 1 && blocks[0].type === "text"
    ? blocks[0].text
    : blocks;
}

function convertMessages(
  messages: readonly ModelMessage[],
  origin: ModelOrigin,
  declaredNames: ReadonlySet<string>,
  updates: ReadonlyMap<number, ConversationUpdate>,
  offset: number,
  includeTailUpdate: boolean,
  converted: ConvertedAnthropicMessages = { messages: [] },
): ConvertedAnthropicMessages {
  const systemParts: string[] = [];
  const anthropicMessages = converted.messages;
  let pendingToolResults: ToolResultBlockParam[] = [];

  let sidecar: ContentBlockParam[] = [];

  const appendUserContent = (content: string | ContentBlockParam[]): void => {
    const previous = anthropicMessages.at(-1);
    if (previous?.role !== "user") {
      anthropicMessages.push({ role: "user", content });
      return;
    }
    if (previous.content === "") {
      previous.content = content;
      return;
    }
    if (content === "") return;
    const previousBlocks =
      typeof previous.content === "string"
        ? [{ type: "text" as const, text: previous.content }]
        : previous.content;
    const blocks =
      typeof content === "string"
        ? [{ type: "text" as const, text: content }]
        : content;
    previous.content = [...previousBlocks, ...blocks];
  };

  const flushToolResults = (): void => {
    if (pendingToolResults.length === 0) {
      return;
    }

    anthropicMessages.push({
      role: "user",
      content: [...pendingToolResults, ...sidecar],
    });
    pendingToolResults = [];
    sidecar = [];
  };

  function appendUpdate(index: number): void {
    const update = updates.get(index);
    if (!update) return;
    if (update.tools?.length)
      throw new Error("Anthropic conversation updates cannot add tools.");
    if (update.effort === undefined) return;
    const effort = update.effort;
    if (
      effort !== "low" &&
      effort !== "medium" &&
      effort !== "high" &&
      effort !== "xhigh" &&
      effort !== "max"
    )
      throw new Error("Unsupported per-message Anthropic effort.");
    flushToolResults();
    const control: MessageParam & {
      output_config: BetaSystemMessageOutputConfig;
    } = {
      role: "system",
      content: [],
      output_config: { effort },
    };
    anthropicMessages.push(control);
  }

  for (const [index, rawMessage] of messages.entries()) {
    appendUpdate(offset + index);
    if (
      "function_call" in rawMessage ||
      "tool_calls" in rawMessage ||
      "tool_call_id" in rawMessage
    )
      throw new Error(
        "Unsupported legacy model message for Anthropic provider.",
      );
    switch (rawMessage.role) {
      case "system":
      case "developer": {
        flushToolResults();
        const systemText = normalizeTextBlocks(
          rawMessage.content,
          `${rawMessage.role} message`,
        );
        if (typeof systemText === "string") {
          if (systemText) {
            systemParts.push(systemText);
          }
        } else {
          const mergedText = systemText.map((block) => block.text).join("");
          if (mergedText) {
            systemParts.push(mergedText);
          }
        }
        break;
      }
      case "user": {
        flushToolResults();
        appendUserContent(userContent(rawMessage.content));
        break;
      }
      case "assistant": {
        flushToolResults();
        const content = convertAssistantContent(
          rawMessage,
          origin,
          declaredNames,
        );
        if (typeof content === "string" || content.length > 0) {
          anthropicMessages.push({ role: "assistant", content });
        }
        break;
      }
      case "tool": {
        pendingToolResults.push({
          type: "tool_result",
          tool_use_id: rawMessage.callId,
          content: toolContent(rawMessage, sidecar),
          ...(rawMessage.isError === true ? { is_error: true } : {}),
        });
        break;
      }
      default:
        throw new Error("Unsupported message role for Anthropic provider.");
    }
  }

  if (includeTailUpdate) appendUpdate(offset + messages.length);
  flushToolResults();

  if (systemParts.length > 0) {
    const text = systemParts.join("\n\n");
    if (Array.isArray(converted.system)) {
      converted.system.push({ type: "text", text });
    } else {
      converted.system = converted.system
        ? `${converted.system}\n\n${text}`
        : text;
    }
  }
  return converted;
}

function convertTools(
  tools: InterfaceProviderRequest["tools"],
): Tool[] | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }

  return tools.map((tool) => {
    const parameters = toolParameterSchema(tool.inputSchema);
    if (parameters.type !== "object") {
      throw new Error(`Tool '${tool.name}' must define an object JSON schema.`);
    }

    return {
      name: tool.name,
      description: tool.description,
      input_schema: parameters as Tool["input_schema"],
    };
  });
}

function applyLastBlockCacheControl(
  converted: ConvertedAnthropicMessages,
): boolean {
  const { messages } = converted;
  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex -= 1
  ) {
    const message = messages[messageIndex];
    if (message.role === "system") continue;
    if (typeof message.content === "string") {
      if (message.content.length === 0) {
        continue;
      }
      messages[messageIndex] = {
        ...message,
        content: [
          {
            type: "text",
            text: message.content,
            cache_control: { type: "ephemeral" },
          },
        ],
      };
      return true;
    }

    for (
      let blockIndex = message.content.length - 1;
      blockIndex >= 0;
      blockIndex -= 1
    ) {
      const block = message.content[blockIndex];
      if (block.type === "thinking" || block.type === "redacted_thinking")
        continue;
      const markedBlock = {
        ...block,
        cache_control: { type: "ephemeral" as const },
      } as ContentBlockParam;
      messages[messageIndex] = {
        ...message,
        content: message.content.map((candidate, index) =>
          index === blockIndex ? markedBlock : candidate,
        ),
      };
      return true;
    }
  }
  if (typeof converted.system === "string" && converted.system.length > 0) {
    converted.system = [
      {
        type: "text",
        text: converted.system,
        cache_control: { type: "ephemeral" },
      },
    ];
    return true;
  }
  return false;
}

function applyStableSystemCacheControl(
  converted: ConvertedAnthropicMessages,
): void {
  if (typeof converted.system === "string" && converted.system.length > 0) {
    converted.system = [
      {
        cache_control: { type: "ephemeral" },
        text: converted.system,
        type: "text",
      },
    ];
  }
}

function buildRequestParams(
  request: InterfaceProviderRequest,
  options: CreateInterfaceProviderOptions,
): MessageCreateParams {
  const origin: ModelOrigin = {
    provider: options.id,
    model: request.model,
    protocol: "anthropic",
    endpoint: options.baseUrl,
  };
  const messages = normalizeReplayToolCallIds(request.messages, origin);
  const declaredNames = new Set(request.tools?.map((tool) => tool.name));
  const projection = request.conversationProjection;
  const updates = indexConversationUpdates(projection, request.messages.length);
  const messageBoundary =
    request.promptCache.strategy === "anthropic-explicit-last-block" ||
    request.promptCache.strategy === "anthropic-top-level-auto"
      ? request.promptCache.messageBoundary
      : undefined;
  // Convert history independently: tool-result grouping changes wire indices.
  // The appended summary instruction must never become the cache breakpoint.
  const convertedMessages = convertMessages(
    messageBoundary === undefined
      ? messages
      : messages.slice(0, messageBoundary + 1),
    origin,
    declaredNames,
    updates,
    0,
    messageBoundary === undefined,
  );
  if (
    (request.promptCache.strategy === "anthropic-explicit-last-block" ||
      messageBoundary !== undefined) &&
    !applyLastBlockCacheControl(convertedMessages)
  ) {
    throw new Error(
      "Anthropic explicit cache strategy requires an eligible content block.",
    );
  }
  if (request.promptCache.strategy === "anthropic-top-level-auto") {
    applyStableSystemCacheControl(convertedMessages);
  }
  if (messageBoundary !== undefined) {
    const tail = messages.slice(messageBoundary + 1);
    const firstConversationMessage = tail.find(
      (message) => message.role !== "system" && message.role !== "developer",
    );
    if (firstConversationMessage?.role === "tool")
      throw new Error(
        "Anthropic cache boundary cannot split a tool roundtrip.",
      );
    convertMessages(
      tail,
      origin,
      declaredNames,
      updates,
      messageBoundary + 1,
      true,
      convertedMessages,
    );
  }
  const params: MessageCreateParams = {
    model: request.model,
    messages: convertedMessages.messages,
    max_tokens: request.maxTokens,
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
  };

  const reasoningWire = toAnthropicReasoningWire(request.reasoning);
  if (reasoningWire.thinking) params.thinking = reasoningWire.thinking;
  const effort = projection
    ? projection.baseEffort
    : reasoningWire.output_config?.effort;
  if (effort !== undefined) {
    if (!isReasoningEffort(effort) || effort === "minimal") {
      throw new Error("Unsupported Anthropic output effort.");
    }
    params.output_config = {
      effort: effort as NonNullable<
        MessageCreateParams["output_config"]
      >["effort"],
    };
  }

  if (convertedMessages.system?.length) {
    params.system = convertedMessages.system;
  }

  if (
    request.promptCache.strategy === "anthropic-top-level-auto" &&
    messageBoundary === undefined
  ) {
    params.cache_control = { type: "ephemeral" };
  }

  const tools = convertTools(request.tools);
  if (tools) {
    params.tools = tools;
  }

  const opaque = new Map<object, true>();
  for (const message of params.messages) {
    if (message.role !== "assistant" || !Array.isArray(message.content))
      continue;
    for (const block of message.content) {
      if (block.type === "thinking" || block.type === "redacted_thinking")
        opaque.set(block, true);
    }
  }
  return sanitizeWirePayload(params, opaque);
}

type PendingBlock =
  | Exclude<NativeAnthropicBlock, { type: "tool_use" }>
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: unknown;
    };
interface PendingNativeBlock {
  block: PendingBlock;
  stopped: boolean;
  json: string;
}

/** Attempt-local raw assembly keeps initial input separate from JSON deltas. */
class AnthropicNativeAccumulator {
  private readonly blocks = new Map<number, PendingNativeBlock>();
  private stopped = false;
  private finishReason: InterfaceProviderFinishReason | undefined;

  update(
    event: RawMessageStreamEvent,
  ): InterfaceProviderStreamEvent | undefined {
    if (this.stopped) throw new Error("Anthropic event after message_stop.");
    if (this.finishReason !== undefined) {
      const allowed =
        event.type === "message_stop" ||
        event.type === "content_block_stop" ||
        (event.type === "message_delta" &&
          (event.delta.stop_reason ?? null) === null) ||
        (event.type === "content_block_delta" &&
          event.delta.type === "signature_delta");
      if (!allowed) throw new Error("Anthropic output after finish reason.");
    }
    if (event.type === "message_delta") {
      this.finishReason =
        mapStopReason(event.delta.stop_reason) ?? this.finishReason;
      return;
    }
    if (event.type === "message_stop") {
      this.stopped = true;
      return;
    }
    if (event.type === "content_block_start") {
      if (event.index !== this.blocks.size || this.blocks.has(event.index)) {
        throw new Error("Conflicting Anthropic content block order.");
      }
      const raw = event.content_block;
      let block: PendingBlock;
      switch (raw.type) {
        case "text":
          block = { type: "text", text: raw.text };
          break;
        case "thinking":
          block = {
            type: "thinking",
            thinking: raw.thinking,
            signature: raw.signature,
          };
          break;
        case "redacted_thinking":
          block = { type: "redacted_thinking", data: raw.data };
          break;
        case "tool_use":
          if (
            typeof raw.id !== "string" ||
            !raw.id.trim() ||
            typeof raw.name !== "string"
          ) {
            throw new Error("Invalid Anthropic tool_use block.");
          }
          if (
            [...this.blocks.values()].some(
              (entry) =>
                entry.block.type === "tool_use" && entry.block.id === raw.id,
            )
          ) {
            throw new Error("Duplicate Anthropic tool call id.");
          }
          block = {
            type: "tool_use",
            id: raw.id,
            name: raw.name,
            input: raw.input,
          };
          break;
        default:
          throw new Error("Unsupported Anthropic native content block.");
      }
      this.blocks.set(event.index, { block, stopped: false, json: "" });
      if (block.type === "text" && block.text) return { textDelta: block.text };
      return;
    }
    if (
      event.type !== "content_block_delta" &&
      event.type !== "content_block_stop"
    )
      return;
    const entry = this.blocks.get(event.index);
    if (!entry) throw new Error("Anthropic delta references an unknown block.");
    if (event.type === "content_block_stop") {
      entry.stopped = true;
      return;
    }
    const delta = event.delta;
    if (entry.stopped && delta.type !== "signature_delta")
      throw new Error("Anthropic delta after content block stop.");
    switch (delta.type) {
      case "text_delta":
        if (entry.block.type !== "text")
          throw new Error("Conflicting Anthropic text delta.");
        entry.block.text += delta.text;
        break;
      case "thinking_delta":
        if (entry.block.type !== "thinking")
          throw new Error("Conflicting Anthropic thinking delta.");
        entry.block.thinking += delta.thinking;
        break;
      case "signature_delta":
        if (entry.block.type !== "thinking")
          throw new Error("Conflicting Anthropic signature delta.");
        if (entry.block.signature && entry.block.signature !== delta.signature)
          throw new Error("Conflicting Anthropic signature.");
        entry.block.signature = delta.signature;
        break;
      case "input_json_delta":
        if (entry.block.type !== "tool_use")
          throw new Error("Conflicting Anthropic tool input delta.");
        entry.json += delta.partial_json;
        break;
      case "citations_delta":
        if (entry.block.type !== "text")
          throw new Error("Conflicting Anthropic citations delta.");
        break;
      default:
        throw new Error("Unsupported Anthropic native delta.");
    }
    return undefined;
  }

  finalize(): InterfaceProviderStreamEvent | undefined {
    if (!this.stopped)
      throw new ProviderStreamEofError("Incomplete Anthropic message stream.");
    if (!this.finishReason)
      throw new Error("Incomplete Anthropic message stream.");
    if (this.blocks.size === 0) return;
    // Truncated output can retain trusted usage, but cannot become replayable state.
    if (
      this.finishReason === "length" ||
      this.finishReason === "content_filter"
    )
      return;
    const items: NativeAnthropicBlock[] = [];
    let skippedUnsignedThinking = false;
    const toolCallDeltas: NonNullable<
      InterfaceProviderStreamEvent["toolCallDeltas"]
    > = [];
    for (const [index, entry] of this.blocks) {
      if (!entry.stopped)
        throw new Error("Incomplete Anthropic content block.");
      const block = entry.block;
      // Compatible endpoints can stream thinking without a replay signature.
      if (block.type === "thinking" && !block.signature) {
        skippedUnsignedThinking = true;
        continue;
      }
      if (block.type === "redacted_thinking" && !block.data)
        throw new Error("Anthropic redacted thinking data is missing.");
      if (block.type === "tool_use") {
        const json =
          entry.json ||
          (block.input === undefined
            ? "undefined"
            : JSON.stringify(block.input));
        const parsed = parseToolArguments(json);
        if (
          entry.json &&
          !parsed.parseError &&
          typeof block.input === "object" &&
          block.input !== null &&
          !Array.isArray(block.input) &&
          Object.keys(block.input).length > 0 &&
          !isDeepStrictEqual(block.input, parsed.input)
        ) {
          throw new Error(
            "Conflicting Anthropic initial tool input and JSON deltas.",
          );
        }
        if (!entry.json) toolCallDeltas.push({ index, argumentsDelta: json });
        items.push({ ...block, input: parsed.input });
        continue;
      }
      items.push(block);
    }
    if (
      skippedUnsignedThinking &&
      (items.length === 0 ||
        items.some(
          (block) =>
            block.type === "thinking" || block.type === "redacted_thinking",
        ))
    )
      throw new Error("Anthropic thinking signature is missing.");
    const needsNative =
      items.length > 1 || items.some((block) => block.type !== "text");
    if (!needsNative && toolCallDeltas.length === 0) return;
    return {
      ...(needsNative
        ? { nativeOutput: { protocol: "anthropic" as const, items } }
        : {}),
      ...(toolCallDeltas.length > 0 ? { toolCallDeltas } : {}),
    };
  }
}

function buildStreamEvent(
  event: RawMessageStreamEvent,
  tokenUsage: InterfaceProviderStreamEvent["tokenUsage"],
): InterfaceProviderStreamEvent | null {
  switch (event.type) {
    case "content_block_start":
      if (event.content_block.type === "tool_use") {
        return {
          toolCallDeltas: [
            {
              index: event.index,
              id: event.content_block.id,
              name: event.content_block.name,
            },
          ],
        };
      }
      return null;
    case "content_block_delta":
      if (event.delta.type === "text_delta") {
        return { textDelta: event.delta.text };
      }
      if (event.delta.type === "input_json_delta") {
        return {
          toolCallDeltas: [
            {
              index: event.index,
              argumentsDelta: event.delta.partial_json,
            },
          ],
        };
      }
      return null;
    case "message_delta": {
      const streamEvent: InterfaceProviderStreamEvent = {
        finishReason: mapStopReason(event.delta.stop_reason),
        rawFinishReason: event.delta.stop_reason ?? undefined,
        tokenUsage,
      };

      return streamEvent.finishReason || streamEvent.tokenUsage
        ? streamEvent
        : null;
    }
    case "message_start":
      return tokenUsage ? { tokenUsage } : null;
    case "content_block_stop":
    case "message_stop":
    default:
      return null;
  }
}

/** Messages paths in the SDK already start with /v1. Keep any gateway prefix. */
function anthropicSdkBaseUrl(baseUrl: string): string {
  if (!URL.canParse(baseUrl)) return baseUrl;
  const url = new URL(baseUrl);
  if (!/\/v1\/*$/u.test(url.pathname)) return baseUrl;
  url.pathname = url.pathname.replace(/\/v1\/*$/u, "");
  return url.href;
}

export function createAnthropicProvider(
  options: CreateInterfaceProviderOptions,
): InterfaceProviderInstance<Anthropic> {
  const reportTokenUsage =
    options.tokenUsageReporter ?? ((_diagnostic): void => undefined);
  const client = withoutEnvCustomHeaders(
    "ANTHROPIC_CUSTOM_HEADERS",
    () =>
      new Anthropic({
        apiKey: options.apiKey,
        // The SDK would otherwise send the shell's ANTHROPIC_AUTH_TOKEN as a
        // Bearer header to whatever upstream this model is configured for.
        authToken: null,
        baseURL: anthropicSdkBaseUrl(options.baseUrl),
        maxRetries: 0,
      }),
  );

  const conversationUpdateCapabilities = conversationUpdateCapabilitiesFor(
    "anthropic",
    options.conversationUpdateModel,
  );
  return {
    conversationUpdateCapabilities,
    id: options.id,
    kind: "anthropic",
    client,
    streamResponse(
      request: InterfaceProviderRequest,
    ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
      let params: ReturnType<typeof buildRequestParams>;
      try {
        if (
          request.conversationProjection &&
          (!conversationUpdateCapabilities(request.model, request.reasoning)
            .effort ||
            request.conversationProjection.baseTools)
        )
          throw new Error(
            "Conversation projection is unsupported for this Anthropic request.",
          );
        params = buildRequestParams(request, options);
      } catch (error) {
        throw new ModelRequestValidationError(error);
      }
      // Read the raw SDK events so the adapter can distinguish EOF from a
      // completed message and validate the protocol's own terminal event.
      const create = request.conversationProjection
        ? client.beta.messages.create(
            {
              ...params,
              stream: true,
              betas: ["mid-conversation-output-config-2026-07-01"],
            },
            { signal: request.signal },
          )
        : client.messages.create(
            { ...params, stream: true },
            { signal: request.signal },
          );
      return create.then(async function* (events): AsyncGenerator<
        InterfaceProviderStreamEvent,
        void,
        unknown
      > {
        const usage = createAnthropicUsageAccumulator(reportTokenUsage);
        const native = new AnthropicNativeAccumulator();
        let started = false;
        for await (const rawEvent of events) {
          request.onActivity?.();
          const startsMessage = rawEvent.type === "message_start";
          if (startsMessage ? started : !started)
            throw new Error("Unexpected Anthropic message event order.");
          started = true;
          const initial = native.update(rawEvent);
          if (initial) yield initial;
          const rawUsage =
            rawEvent.type === "message_start"
              ? rawEvent.message.usage
              : rawEvent.type === "message_delta"
                ? rawEvent.usage
                : undefined;
          const tokenUsage = rawUsage ? usage.update(rawUsage) : undefined;
          const reasoningTokens = tokenUsage?.reasoningTokens;
          if (rawEvent.type === "message_start") {
            // message_start usage initializes attempt-local accounting. It
            // is deliberately not exposed as a half-complete provider frame;
            // the terminal message_delta receives the merged snapshot.
            continue;
          }
          const event = buildStreamEvent(rawEvent, tokenUsage);
          if (event) {
            yield {
              ...event,
              ...(rawEvent.type === "message_delta" &&
              reasoningTokens !== undefined
                ? { reasoningTokens }
                : {}),
            };
          }
        }
        if (request.signal?.aborted || events.controller.signal.aborted)
          throw new APIUserAbortError();
        const final = native.finalize();
        if (final) yield final;
      });
    },
    isAbortError(error: unknown): boolean {
      return error instanceof APIUserAbortError;
    },
  };
}
