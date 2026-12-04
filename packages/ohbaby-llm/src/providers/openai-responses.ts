import { toolParameterSchema } from "./tool-schema.js";
import { parseToolArguments } from "./tool-arguments.js";
import { sanitizeReplayToolName } from "./tool-name.js";
import { normalizeReplayToolCallIds } from "./tool-call-id.js";
import { sanitizeWirePayload } from "./sanitize-unicode.js";
import OpenAI, { APIUserAbortError } from "openai";
import { audioDataUrl, toolMediaLabel } from "./media-parts.js";
import { toolResultText } from "./tool-result-text.js";
import { ModelRequestValidationError } from "./request-validation-error.js";
import type {
  ResponseCreateParamsStreaming,
  ResponseInput,
  ResponseInputContent,
  ResponseInputText,
  ResponseInputImage,
  FunctionTool,
} from "openai/resources/responses/responses";
import type {
  CreateInterfaceProviderOptions,
  InterfaceProviderInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  ModelToolDefinition,
  ModelToolPart,
  ModelFilePart,
  ConversationUpdate,
} from "./types.js";
import {
  indexConversationUpdates,
  conversationUpdateCapabilitiesFor,
} from "./conversation-updates.js";
import { isReasoningEffort } from "../config/validation.js";
import { nativeOutputForMessage, type ModelOrigin } from "./native-state.js";
import { toResponsesReasoningWire } from "./reasoning.js";
import { mapResponsesStream } from "./openai-responses-stream.js";
import { openAIClientIsolation, withoutEnvCustomHeaders } from "./sdk-env.js";

function rejectRequest(reason: string): never {
  throw new Error(`Responses request: ${reason}`);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return rejectRequest(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function allowedKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key))
      rejectRequest(`${label} has unsupported field ${String(key)}`);
  }
}

function string(value: unknown, label: string, nonempty = false): string {
  if (typeof value !== "string" || (nonempty && value.trim().length === 0))
    return rejectRequest(
      `${label} must be ${nonempty ? "a nonempty" : "a"} string`,
    );
  return value;
}

function convertTool(rawTool: ModelToolDefinition): FunctionTool {
  const tool = object(rawTool, "tool");
  allowedKeys(tool, ["name", "description", "inputSchema"], "tool");
  return {
    type: "function",
    name: string(tool.name, "tool name", true),
    parameters: toolParameterSchema(object(tool.inputSchema, "parameters")),
    strict: false,
    ...(tool.description === undefined
      ? {}
      : { description: string(tool.description, "description") }),
  };
}

// Compatible Responses endpoints additionally accept these two user input blocks.
type InputMediaExtension =
  | { type: "input_audio"; format: string; data: string }
  | { type: "input_video"; video_url: string };

function inputPart(
  part: ModelToolPart | ModelFilePart,
): ResponseInputText | ResponseInputImage | InputMediaExtension {
  switch (part.type) {
    case "text":
      allowedKeys(
        object(part, "text part"),
        ["type", "text", "source"],
        "text part",
      );
      return { type: "input_text", text: string(part.text, "input text") };
    case "image_url":
      return {
        type: "input_image",
        image_url: string(part.image_url.url, "image URL", true),
        detail: part.image_url.detail ?? "auto",
      };
    case "input_audio":
      return {
        type: "input_audio",
        format: part.input_audio.format,
        data: audioDataUrl(part),
      };
    case "video_url":
      return {
        type: "input_video",
        video_url: string(part.video_url.url, "video URL", true),
      };
    default:
      return rejectRequest("unsupported input content part");
  }
}

type ResponsesEffort = NonNullable<
  NonNullable<ResponseCreateParamsStreaming["reasoning"]>["effort"]
>;

function nativeResponsesEffort(effort: string): ResponsesEffort {
  switch (effort) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    default:
      return rejectRequest("unsupported native Responses reasoning effort");
  }
}

function appendUpdate(
  input: ResponseInput,
  update: ConversationUpdate | undefined,
  declaredNames: Set<string>,
): void {
  if (update?.effort !== undefined) {
    input.push({
      type: "configuration_update",
      reasoning: {
        effort: nativeResponsesEffort(update.effort),
      },
    });
  }
  if (update?.tools?.length) {
    const tools = update.tools.map(convertTool);
    for (const tool of tools) declaredNames.add(tool.name);
    input.push({
      type: "additional_tools",
      role: "developer",
      tools,
    });
  }
}

function buildRequestParams(
  request: InterfaceProviderRequest,
  origin: ModelOrigin,
): ResponseCreateParamsStreaming {
  const projection = request.conversationProjection;
  const updates = indexConversationUpdates(projection, request.messages.length);
  const tools = (projection?.baseTools ?? request.tools)?.map(convertTool);
  const declaredNames = new Set(tools?.map((tool) => tool.name));
  const instructions: string[] = [];
  const input: ResponseInput = [];
  const opaque = new Map<object, "encrypted_content">();
  const modelName = request.model.split("/").at(-1);
  const usesDeveloperPrefix =
    modelName === "gpt-6.2-sol" || modelName === "gpt-6.2-astra";
  const messages = normalizeReplayToolCallIds(request.messages, origin);
  let sidecar: (ResponseInputText | InputMediaExtension)[] = [];
  const flushSidecar = (): void => {
    if (sidecar.length) {
      input.push({ role: "user", content: sidecar as ResponseInputContent[] });
      sidecar = [];
    }
  };
  for (const [index, replayMessage] of messages.entries()) {
    const message = object(request.messages[index], "message");
    if (replayMessage.role !== "tool" || updates.has(index)) flushSidecar();
    appendUpdate(input, updates.get(index), declaredNames);
    switch (replayMessage.role) {
      case "system": {
        allowedKeys(message, ["role", "content"], "system message");
        const content = string(message.content, "system content");
        // GPT-6.2 renders top-level instructions after the cacheable input.
        if (index === 0 && usesDeveloperPrefix)
          input.push({ role: "developer", content });
        else instructions.push(content);
        break;
      }
      case "user":
        allowedKeys(message, ["role", "content"], "user message");
        input.push({
          role: "user",
          content:
            typeof replayMessage.content === "string"
              ? replayMessage.content
              : (replayMessage.content.map(
                  inputPart,
                ) as ResponseInputContent[]),
        });
        break;
      case "assistant": {
        allowedKeys(
          message,
          ["role", "content", "toolCalls", "modelState"],
          "assistant message",
        );
        const native = nativeOutputForMessage(replayMessage, origin);
        if (native !== undefined) {
          if (native.protocol !== "openai-responses")
            rejectRequest("native output protocol mismatch");
          for (const item of native.items) {
            if (item.type === "function_call") {
              string(item.call_id, "call id", true);
              input.push({
                ...item,
                name: sanitizeReplayToolName(item.name, declaredNames),
                arguments: parseToolArguments(item.arguments).replayJson,
              });
              continue;
            }
            if (item.type === "reasoning")
              opaque.set(item, "encrypted_content");
            input.push(item);
          }
          break;
        }
        if (typeof message.content === "string")
          input.push({ role: "assistant", content: message.content });
        else if (message.content !== undefined && message.content !== null)
          rejectRequest(
            "assistant content must be a string or absent with tool calls",
          );
        if (message.toolCalls !== undefined) {
          if (!Array.isArray(message.toolCalls))
            rejectRequest("toolCalls must be an array");
          for (const [position, rawCall] of message.toolCalls.entries()) {
            const call = object(rawCall, "tool_call");
            allowedKeys(call, ["callId", "name", "argumentsJson"], "tool_call");
            const callId = string(call.callId, "call id", true);
            input.push({
              type: "function_call",
              call_id: replayMessage.toolCalls?.[position]?.callId ?? callId,
              name: sanitizeReplayToolName(
                string(call.name, "function name"),
                declaredNames,
              ),
              arguments: parseToolArguments(
                string(call.argumentsJson, "function arguments"),
              ).replayJson,
            });
          }
        }
        if (
          (message.content === undefined || message.content === null) &&
          (!Array.isArray(message.toolCalls) || message.toolCalls.length === 0)
        )
          rejectRequest("assistant requires text or tool calls");
        break;
      }
      case "tool": {
        allowedKeys(
          message,
          ["role", "content", "callId", "isError"],
          "tool message",
        );
        if (
          message.isError !== undefined &&
          typeof message.isError !== "boolean"
        )
          rejectRequest("tool isError must be a boolean");
        string(message.callId, "callId", true);
        let output: string | (ResponseInputImage | ResponseInputText)[];
        if (typeof replayMessage.content === "string") {
          output = toolResultText(replayMessage.content);
        } else {
          const native: (ResponseInputImage | ResponseInputText)[] = [];
          const extensions: InputMediaExtension[] = [];
          for (const part of replayMessage.content) {
            const block = inputPart(part);
            if (block.type === "input_audio" || block.type === "input_video")
              extensions.push(block);
            else native.push(block);
          }
          const label: ResponseInputText = {
            type: "input_text",
            text: toolMediaLabel(replayMessage.callId).text,
          };
          if (extensions.length) sidecar.push(label, ...extensions);
          if (native.some((block) => block.type === "input_image"))
            native.unshift(label);
          output = native.length ? native : toolResultText("");
        }
        input.push({
          type: "function_call_output",
          call_id: replayMessage.callId,
          output,
        });
        break;
      }
      default:
        rejectRequest(`unsupported message role ${String(message.role)}`);
    }
  }
  flushSidecar();
  appendUpdate(input, updates.get(request.messages.length), declaredNames);
  const reasoningWire = toResponsesReasoningWire(request.reasoning);
  const effort = projection
    ? projection.baseEffort
    : reasoningWire.reasoning?.effort;
  if (effort !== undefined && effort !== "none" && !isReasoningEffort(effort))
    rejectRequest(`unsupported Responses reasoning effort ${String(effort)}`);
  return sanitizeWirePayload<ResponseCreateParamsStreaming>(
    {
      model: request.model,
      ...(effort === undefined
        ? {}
        : {
            reasoning: {
              effort: projection
                ? nativeResponsesEffort(effort)
                : (effort as ResponsesEffort),
            },
          }),
      ...(reasoningWire.include === undefined
        ? {}
        : { include: reasoningWire.include }),
      input,
      ...(request.temperature === undefined
        ? {}
        : { temperature: request.temperature }),
      max_output_tokens: request.maxTokens,
      store: false,
      stream: true,
      ...(instructions.length === 0
        ? {}
        : { instructions: instructions.join("\n\n") }),
      ...(!tools?.length ? {} : { tools }),
    },
    opaque,
  );
}

export function createOpenAIResponsesProvider(
  options: CreateInterfaceProviderOptions,
): InterfaceProviderInstance<OpenAI> {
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
  const conversationUpdateCapabilities = conversationUpdateCapabilitiesFor(
    "openai-responses",
    options.conversationUpdateModel,
  );
  return {
    conversationUpdateCapabilities,
    id: options.id,
    kind: "openai-responses",
    client,
    async streamResponse(
      request,
    ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
      if (request.signal?.aborted) throw new APIUserAbortError();
      let params: ReturnType<typeof buildRequestParams>;
      try {
        if (
          request.conversationProjection &&
          !conversationUpdateCapabilities(request.model, request.reasoning)
            .tools
        )
          rejectRequest("conversation updates are unsupported on this route");
        params = buildRequestParams(request, {
          provider: options.id,
          model: request.model,
          protocol: "openai-responses",
          endpoint: options.baseUrl,
        });
      } catch (error) {
        throw new ModelRequestValidationError(error);
      }
      const stream = await client.responses.create(params, {
        signal: request.signal,
      });
      return mapResponsesStream(
        stream,
        options.tokenUsageReporter,
        request.signal,
        request.onActivity,
      );
    },
    isAbortError(error): boolean {
      return error instanceof APIUserAbortError;
    },
  };
}
