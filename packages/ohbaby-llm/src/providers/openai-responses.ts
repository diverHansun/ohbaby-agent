import OpenAI, { APIUserAbortError } from "openai";
import { ModelRequestValidationError } from "./request-validation-error.js";
import type {
  ResponseCreateParamsStreaming,
  ResponseInput,
  FunctionTool,
} from "openai/resources/responses/responses";
import type {
  CreateInterfaceProviderOptions,
  InterfaceProviderInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  ModelToolDefinition,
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
    parameters: object(tool.inputSchema, "parameters"),
    strict: false,
    ...(tool.description === undefined
      ? {}
      : { description: string(tool.description, "description") }),
  };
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
    input.push({
      type: "additional_tools",
      role: "developer",
      tools: update.tools.map(convertTool),
    });
  }
}

function buildRequestParams(
  request: InterfaceProviderRequest,
  origin: ModelOrigin,
): ResponseCreateParamsStreaming {
  const projection = request.conversationProjection;
  const updates = indexConversationUpdates(projection, request.messages.length);
  const instructions: string[] = [];
  const input: ResponseInput = [];
  const modelName = request.model.split("/").at(-1);
  const usesDeveloperPrefix =
    modelName === "gpt-6.2-sol" || modelName === "gpt-6.2-astra";
  for (const [index, rawMessage] of request.messages.entries()) {
    appendUpdate(input, updates.get(index));
    const message = object(rawMessage, "message");
    switch (message.role) {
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
          content: Array.isArray(message.content)
            ? message.content.map((rawPart) => {
                const part = object(rawPart, "user text part");
                allowedKeys(part, ["type", "text", "source"], "user text part");
                if (part.type !== "text")
                  rejectRequest("user content must contain text parts");
                return {
                  type: "input_text" as const,
                  text: string(part.text, "user text"),
                };
              })
            : string(message.content, "user content"),
        });
        break;
      case "assistant": {
        allowedKeys(
          message,
          ["role", "content", "toolCalls", "modelState"],
          "assistant message",
        );
        if (rawMessage.role !== "assistant")
          rejectRequest("invalid assistant role");
        const native = nativeOutputForMessage(rawMessage, origin);
        if (native !== undefined) {
          if (native.protocol !== "openai-responses")
            rejectRequest("native output protocol mismatch");
          input.push(...native.items);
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
          for (const rawCall of message.toolCalls) {
            const call = object(rawCall, "tool_call");
            allowedKeys(call, ["callId", "name", "argumentsJson"], "tool_call");
            input.push({
              type: "function_call",
              call_id: string(call.callId, "call id", true),
              name: string(call.name, "function name", true),
              arguments: string(call.argumentsJson, "function arguments"),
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
      case "tool":
        allowedKeys(message, ["role", "content", "callId"], "tool message");
        input.push({
          type: "function_call_output",
          call_id: string(message.callId, "callId", true),
          output: string(message.content, "tool content"),
        });
        break;
      default:
        rejectRequest(`unsupported message role ${String(message.role)}`);
    }
  }
  appendUpdate(input, updates.get(request.messages.length));
  const tools = (projection?.baseTools ?? request.tools)?.map(convertTool);
  const reasoningWire = toResponsesReasoningWire(request.reasoning);
  const effort = projection
    ? projection.baseEffort
    : reasoningWire.reasoning?.effort;
  if (effort !== undefined && effort !== "none" && !isReasoningEffort(effort))
    rejectRequest(`unsupported Responses reasoning effort ${String(effort)}`);
  return {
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
  };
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
