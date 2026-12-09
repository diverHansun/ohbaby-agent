import {
  contentWithMedia,
  type ResolvedMedia,
} from "./session-media-projection.js";
import { shortenMcpToolName } from "../../mcp/tool-name.js";
import {
  ModelStateSchema,
  validateNativeProjection,
  sameModelOrigin,
  type ModelOrigin,
} from "ohbaby-llm";
import type { ModelMessage } from "ohbaby-llm";
import type {
  MessageError,
  MessageWithParts,
  Part,
  ToolPart,
} from "../message/index.js";
import { isInterruptionFactPart } from "../message/interruption.js";
import {
  escapeReminderValue,
  isSystemReminderMessage,
  renderReminderText,
} from "../message/origin.js";
import { CONTEXT_SUMMARY_PREAMBLE } from "./compression-prompt.js";
import { isActivePart } from "./filters.js";
import {
  selectActiveInterruptionText,
  selectFailedHistoryText,
} from "./failed-history.js";
import { isSummaryMessage, summaryUserTrailText } from "./summary.js";
import { formatToolResultContentForModel } from "./tool-metadata-projection.js";

const INTERRUPTED_TOOL_RESULT =
  "Tool execution was interrupted before a durable result was recorded. Side effects may have occurred; verify before retrying.";

export function serializeForLlm(input: {
  readonly media?: ResolvedMedia;
  readonly modelOrigin?: ModelOrigin;
  readonly messageRanges?: Map<string, { before: number; after: number }>;
  readonly systemPrompt: string;
  readonly history: readonly MessageWithParts[];
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
}): ModelMessage[] {
  const messages: ModelMessage[] = input.systemPrompt.trim()
    ? [{ role: "system", content: input.systemPrompt }]
    : [];
  for (const message of input.history) {
    const before = messages.length;
    messages.push(
      ...serializeMessageForLlm(
        message,
        input.activeReasoningByMessageId,
        input.modelOrigin,
        input.media,
      ),
    );
    if (messages.length > before)
      input.messageRanges?.set(message.info.id, {
        before,
        after: messages.length,
      });
  }
  return messages;
}

export function serializeHistoryMessages(
  history: readonly MessageWithParts[],
  activeReasoningByMessageId?: ReadonlyMap<string, string>,
  modelOrigin?: ModelOrigin,
  media?: ResolvedMedia,
): ModelMessage[] {
  return history.flatMap((message) =>
    serializeMessageForLlm(
      message,
      activeReasoningByMessageId,
      modelOrigin,
      media,
    ),
  );
}

function outputLimitReminder(
  error: Extract<MessageError, { name: "MessageOutputLengthError" }>,
): string | undefined {
  switch (error.kind) {
    case undefined:
      return undefined;
    case "text":
      return "Your previous response was cut off. Continue directly from where it stopped: no apology, no recap, and do not repeat what you already wrote. Break the remaining work into smaller pieces.";
    case "no_text":
      return "Your previous response was cut off before it produced any visible text. Shorten your reasoning and give the result directly.";
    case "tool_calls": {
      const names = error.toolNames?.map((name) =>
        name.trim()
          ? "`" + escapeReminderValue(name) + "`"
          : "one unnamed tool call",
      );
      return `Your previous response was cut off. These tool calls were not executed: ${names?.length ? names.join(", ") : "one unnamed tool call"}. Their arguments may be incomplete. To perform these operations, re-issue the calls with complete arguments; split large content into several smaller calls.`;
    }
  }
}

function serializeMessageForLlm(
  message: MessageWithParts,
  activeReasoningByMessageId?: ReadonlyMap<string, string>,
  modelOrigin?: ModelOrigin,
  media?: ResolvedMedia,
): ModelMessage[] {
  if (message.info.role === "assistant" && message.info.finish === "error") {
    const content = selectFailedHistoryText(message);
    if (content === undefined) return [];
    const result: ModelMessage[] = [{ role: "assistant", content }];
    const error = message.info.error;
    if (error?.name === "MessageOutputLengthError") {
      const notice = outputLimitReminder(error);
      if (notice !== undefined)
        result.push({
          role: "user",
          content: [
            {
              type: "text",
              source: "system-reminder",
              text: renderReminderText(notice),
            },
          ],
        });
    }
    return result;
  }

  const parts = message.parts.filter(isActivePart);
  if (parts.length === 0) {
    return [];
  }

  if (isSummaryMessage({ info: message.info, parts })) {
    const summary = textContentFromParts(parts).trim();
    if (summary === "") {
      return [];
    }
    const trail = summaryUserTrailText({ info: message.info, parts });
    return [
      {
        role: "user",
        content: `${CONTEXT_SUMMARY_PREAMBLE}\n\n${trail ? trail + "\n\n" : ""}<context_summary>\n${summary}\n</context_summary>`,
      },
    ];
  }

  if (message.info.role === "assistant") {
    const serialized = serializeAssistantMessage(
      message,
      parts.filter((part) => !isInterruptionFactPart(part)),
      activeReasoningByMessageId,
      modelOrigin,
      media,
    );
    const interruption = selectActiveInterruptionText(parts);
    // The accepted native body and tool roundtrip remain intact. A later
    // cancellation is a separate fact following all corresponding results.
    return interruption === undefined
      ? serialized
      : [...serialized, { role: "assistant", content: interruption }];
  }

  if (isSystemReminderMessage({ info: message.info, parts })) {
    return [
      {
        role: "user",
        content: parts.flatMap((part) =>
          part.type === "text" && !part.ignored
            ? [
                {
                  type: "text" as const,
                  text: part.text,
                  source: "system-reminder" as const,
                },
              ]
            : [],
        ),
      },
    ];
  }

  if (
    message.info.role === "user" &&
    media?.size &&
    parts.some(
      (part) => part.type === "text" && !part.ignored && media.has(part.id),
    )
  ) {
    const content = parts.flatMap((part) => {
      if (part.type !== "text" || part.ignored) return [];
      const value = contentWithMedia(part.text, part, media);
      return typeof value === "string"
        ? value
          ? [{ type: "text" as const, text: value }]
          : []
        : value;
    });
    return [
      {
        role: "user",
        content: content.every((block) => block.type === "text")
          ? content.map((block) => block.text).join("")
          : content,
      },
    ];
  }
  const content = textContentFromParts(parts);
  if (content === "") {
    return [];
  }

  return [{ role: message.info.role, content }];
}

function serializeAssistantMessage(
  message: MessageWithParts,
  parts: readonly Part[],
  activeReasoningByMessageId?: ReadonlyMap<string, string>,
  modelOrigin?: ModelOrigin,
  media?: ResolvedMedia,
): ModelMessage[] {
  const projectedToolParts = parts.filter(isToolPart);
  const content = textContentFromParts(parts);

  const nativePart = parts.find((part) => part.type === "model-state");
  let modelState =
    nativePart?.type === "model-state"
      ? ModelStateSchema.parse(nativePart.modelState)
      : undefined;
  if (modelState !== undefined && message.info.time.completed === undefined)
    return [];
  if (
    modelState !== undefined &&
    modelOrigin !== undefined &&
    !sameModelOrigin(modelState.origin, modelOrigin)
  ) {
    if (
      projectedToolParts.some(
        (part) =>
          part.state.status === "pending" || part.state.status === "running",
      )
    )
      throw new Error(
        "Cannot change model source during an unfinished native tool roundtrip",
      );
    modelState = undefined;
  }

  if (projectedToolParts.length === 0) {
    if (modelState !== undefined) {
      const assistant = {
        role: "assistant" as const,
        content: content === "" ? null : content,
        modelState,
      };
      validateNativeProjection(assistant, modelState.output);
      return [assistant];
    }
    return content === "" ? [] : [{ role: "assistant", content }];
  }

  const assistantMessage = {
    role: "assistant",
    ...(modelState === undefined ? {} : { modelState }),
    content: content === "" ? null : content,
    toolCalls: projectedToolParts.map((part) => ({
      callId: part.callId,
      name: part.tool,
      argumentsJson: JSON.stringify(part.state.input),
    })),
  } satisfies ModelMessage;
  if (modelState !== undefined) {
    validateNativeProjection(assistantMessage, modelState.output);
    // ModelStateSchema.parse produced a private copy. Check original names before
    // migrating both projections, leaving signed and encrypted items untouched.
    if (modelState.output.protocol !== "openai-compatible") {
      for (const item of modelState.output.items) {
        if (item.type === "tool_use" || item.type === "function_call")
          item.name = shortenMcpToolName(item.name);
      }
    }
  }
  for (const call of assistantMessage.toolCalls)
    call.name = shortenMcpToolName(call.name);
  const reasoning =
    nativePart === undefined
      ? activeReasoningByMessageId?.get(message.info.id)
      : undefined;
  const assistantWithReasoning =
    reasoning === undefined || reasoning === ""
      ? assistantMessage
      : ({
          ...assistantMessage,
          reasoningText: reasoning,
        } satisfies ModelMessage);

  return [
    assistantWithReasoning,
    ...projectedToolParts.map((part) => ({
      role: "tool" as const,
      callId: part.callId,
      content: contentWithMedia(toolResultContent(part), part, media),
      ...(part.state.status === "completed" ? {} : { isError: true }),
    })),
  ];
}

function textContentFromParts(parts: readonly Part[]): string {
  return parts
    .map((part) => {
      if (part.type === "text") {
        return part.ignored ? "" : part.text;
      }
      return "";
    })
    .join("");
}

function isToolPart(part: Part): part is ToolPart {
  return part.type === "tool";
}

export function toolResultContent(part: ToolPart): string {
  switch (part.state.status) {
    case "completed":
      return formatToolResultContentForModel({
        content: part.state.output,
        metadata: part.state.metadata,
        tool: part.tool,
      });
    case "error":
      return formatToolResultContentForModel({
        content: part.state.error,
        metadata: part.state.metadata,
        tool: part.tool,
      });
    case "aborted":
      return formatToolResultContentForModel({
        content: part.state.output ?? "",
        abortedError: part.state.error,
        metadata: part.state.metadata,
        tool: part.tool,
      });
    case "pending":
      return INTERRUPTED_TOOL_RESULT;
    case "running":
      return INTERRUPTED_TOOL_RESULT;
  }
}
