import { isDeepStrictEqual } from "node:util";
import { estimateNativeStateTokens } from "./native-context.js";
import { sameModelOrigin, type ModelMessage } from "ohbaby-llm";
import {
  isContextSummaryPart,
  isModelContextPart,
  readTokenUsageMetadata,
  isSkillBodyPart,
  type MessageWithParts,
  isSystemReminderPart,
} from "../message/index.js";
import type { ToolDefinition, ToolSource } from "../tool-scheduler/index.js";
import { copiedHistoryIdPrefix } from "../message/id-generator.js";
import { isActivePart } from "./filters.js";
import { isSummaryMessage } from "./summary.js";
import { serializeForLlm } from "./serializer.js";
import type {
  AssembledContext,
  ContextOccupancyComposition,
  PreparedModelRequest,
  TokenCounter,
} from "./types.js";

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "subagent_run",
  "subagent_status",
  "subagent_close",
]);

export interface EstimateContextOccupancyCompositionInput {
  readonly currentTokens?: number;
  readonly protectedInputs?: readonly MessageWithParts[];
  readonly messageRanges?: MessageRanges;
  readonly activeReasoningByMessageId?: ReadonlyMap<string, string>;
  readonly context: AssembledContext;
  readonly request: PreparedModelRequest;
  readonly tailDirectives?: PreparedModelRequest["messages"];
  readonly toolDefinitions?: readonly ToolDefinition[];
}

/** Select the self-owned request material; native reasoning is counted separately. */
function messageForEstimation(message: ModelMessage): object {
  // A data URL is transport encoding. Count the media separately from its surrounding text.
  if (
    (message.role === "tool" || message.role === "user") &&
    typeof message.content !== "string"
  ) {
    return {
      ...message,
      content: message.content.map((block) =>
        block.type === "image_url" ||
        block.type === "input_audio" ||
        block.type === "video_url"
          ? { type: block.type }
          : block,
      ),
    };
  }
  if (message.role !== "assistant") return message;
  const { modelState, reasoningText, ...content } = message;
  return {
    ...content,
    ...(modelState === undefined && reasoningText !== undefined
      ? { reasoningText }
      : {}),
  };
}

// A conservative per-item starting estimate; normal provider usage calibration applies.
function mediaTokens(message: ModelMessage): number {
  if (
    (message.role !== "user" && message.role !== "tool") ||
    typeof message.content === "string"
  )
    return 0;
  return message.content.reduce(
    (sum, block) =>
      sum +
      (block.type === "image_url" ||
      block.type === "input_audio" ||
      block.type === "video_url"
        ? 1024
        : 0),
    0,
  );
}

export function estimatePreparedRequestHeuristic(
  request: PreparedModelRequest,
  tokenCounter: Pick<TokenCounter, "estimateTokens">,
  end?: number,
): number {
  const messages =
    end === undefined ? request.messages : request.messages.slice(0, end);
  const payloads = messages.map((message) =>
    JSON.stringify(messageForEstimation(message)),
  );
  const projection = request.settings?.conversationProjection;
  const tools = projection?.baseTools ?? request.tools;
  if (tools?.length) payloads.push(JSON.stringify(tools));
  for (const update of projection?.updates ?? []) {
    if (end !== undefined && update.beforeMessage >= end) continue;
    if (update.tools)
      payloads.push(
        JSON.stringify({ type: "additional_tools", tools: update.tools }),
      );
    if (update.effort) payloads.push(JSON.stringify({ effort: update.effort }));
  }
  const textTokens = tokenCounter.estimateTokens(payloads.join("\n"));
  if (!Number.isFinite(textTokens) || textTokens < 0)
    throw new Error("Invalid context token estimate");
  return Math.round(
    textTokens +
      messages.reduce(
        (sum, message) =>
          sum +
          mediaTokens(message) +
          (message.role === "assistant" && message.modelState !== undefined
            ? estimateNativeStateTokens(message.modelState, tokenCounter)
            : 0),
        0,
      ),
  );
}

type MessageRanges = Map<string, { before: number; after: number }>;

function reportedInputTokens(message: MessageWithParts): number | undefined {
  const { info } = message;
  if (info.role !== "assistant" || info.error || info.finish === "error")
    return;
  const last = info.modelRequests?.at(-1);
  if (last) {
    if (last.purpose !== "agent-step" || last.outcome !== "success") return;
    if (last.usage) return last.usage.inputTokens;
  } else if (info.time.completed === undefined) return;

  // Older records only saved the same usage on one or more output parts.
  let input: number | undefined;
  for (const part of message.parts) {
    if (!isActivePart(part)) continue;
    const tokens = readTokenUsageMetadata(part.metadata)?.inputTokens;
    if (tokens === undefined) continue;
    if (input !== undefined && input !== tokens) return;
    input = tokens;
  }
  return input;
}

/** Reconstruct the last measured prefix once, using only the already loaded history.
 * The original system prompt and temporary directives may no longer be available.
 */
export function recoverInputEstimate(
  context: AssembledContext,
  modelId: string,
  request: PreparedModelRequest,
  ranges: MessageRanges,
  counter: Pick<TokenCounter, "estimateTokens">,
): { actual: number; sent: number } | undefined {
  // The serialized history moves the summary ahead of retained messages.
  // Only storage order tells us which requests actually followed compaction.
  const history = context.fullHistory;
  if (!history) return;
  const index = history.findLastIndex(
    (m) => m.info.role === "assistant" && m.parts.some(isActivePart),
  );
  if (index < 0) return;
  const message = history[index];
  if (message.info.id.startsWith(copiedHistoryIdPrefix("message"))) return;
  const range = ranges.get(message.info.id);
  if (!range) return;
  const summary = message.parts.find(
    (p) => isActivePart(p) && isContextSummaryPart(p),
  );
  // Summaries have no model id of their own. Check the last ordinary turn.
  const previous = summary
    ? history.findLast(
        (m, i) =>
          i < index && m.info.role === "assistant" && !isSummaryMessage(m),
      )
    : message;
  const origin = context.modelOrigin;
  if (
    previous?.info.role !== "assistant" ||
    previous.info.modelId !== modelId ||
    (origin && previous.info.providerId !== origin.provider)
  )
    return;
  const native = previous.parts.find((p) => p.type === "model-state");
  if (native && origin && !sameModelOrigin(native.modelState.origin, origin))
    return;

  let actual: unknown;
  let end = range.before;
  if (summary?.type === "text") {
    // The checkpoint includes all retained history, not just the summary text.
    // A protected input may still be in flight and cannot safely be counted twice.
    const protectedIds = summary.metadata?.protectedInputIds;
    if (Array.isArray(protectedIds) && protectedIds.length) return;
    actual = summary.metadata?.usageAfterTokens;
    end = range.after;
    for (let i = 0; i < index; i++) {
      end = Math.max(end, ranges.get(history[i].info.id)?.after ?? 0);
    }
  } else {
    // Input usage excludes this assistant's output and its local tool results.
    actual = reportedInputTokens(message);
  }
  if (
    typeof actual !== "number" ||
    !Number.isSafeInteger(actual) ||
    actual <= 0
  )
    return;
  const sent = estimatePreparedRequestHeuristic(request, counter, end);
  return Number.isSafeInteger(sent) && sent > 0 ? { actual, sent } : undefined;
}

type Breakdown = NonNullable<ContextOccupancyComposition["breakdown"]>;
type WeightKey =
  | Exclude<keyof ContextOccupancyComposition, "breakdown" | "conversation">
  | "systemReminders"
  | keyof Breakdown["messages"]
  | keyof Breakdown["toolActivity"];

// Largest remainders, with display order as a stable tie breaker.
function distribute<K extends string>(
  weights: Record<K, number>,
  total: number,
): Record<K, number> {
  const keys = Object.keys(weights) as K[];
  const sum = keys.reduce((n, key) => n + weights[key], 0);
  const result = {} as Record<K, number>;
  let left = total;
  const parts = keys.map((key) => {
    const exact = sum ? (total * weights[key]) / sum : 0;
    result[key] = Math.floor(exact);
    left -= result[key];
    return { key, remainder: exact - result[key] };
  });
  for (const part of parts.sort((a, b) => b.remainder - a.remainder)) {
    if (left-- <= 0) break;
    result[part.key]++;
  }
  return result;
}

function allocate(
  weights: Record<WeightKey, number>,
  currentTokens?: number,
): ContextOccupancyComposition | undefined {
  const messages = {
    user: weights.user,
    assistant: weights.assistant,
    replayedReasoning: weights.replayedReasoning,
    userAttachments: weights.userAttachments,
  };
  const toolActivity = {
    toolCalls: weights.toolCalls,
    toolResults: weights.toolResults,
    toolAttachments: weights.toolAttachments,
    backgroundResults: weights.backgroundResults,
  };
  const sum = (group: Record<string, number>): number =>
    Object.values(group).reduce((a, b) => a + b, 0);
  const raw = sum(weights);
  if (!Number.isFinite(raw) || raw <= 0) return;
  const {
    systemReminders,
    messages: messageCount,
    toolActivity: toolCount,
    ...base
  } = distribute(
    {
      "system-prompt": weights["system-prompt"],
      "builtin-tools": weights["builtin-tools"],
      mcp: weights.mcp,
      skills: weights.skills,
      systemReminders: weights.systemReminders,
      messages: sum(messages),
      toolActivity: sum(toolActivity),
      "subagent-exchanges": weights["subagent-exchanges"],
      "summarized-conversation": weights["summarized-conversation"],
    },
    currentTokens ?? raw,
  );
  return {
    ...base,
    conversation: systemReminders + messageCount + toolCount,
    breakdown: {
      systemReminders,
      messages: distribute(messages, messageCount),
      toolActivity: distribute(toolActivity, toolCount),
    },
  };
}

function inputBucket(source: MessageWithParts): WeightKey {
  const origin = source.info.runtimeInput;
  switch (origin?.kind) {
    case "subagent-status":
    case "subagent-message":
    case "subagent-result":
      return "subagent-exchanges";
    case "background-task-result":
      return origin.sourceId.startsWith("goal-reminder:")
        ? "systemReminders"
        : "backgroundResults";
    case "user-steer":
      return "user";
    default:
      return source.info.role === "system" ? "system-prompt" : "user";
  }
}

export function estimateContextOccupancyComposition(
  input: EstimateContextOccupancyCompositionInput,
  tokenCounter: Pick<TokenCounter, "estimateTokens">,
): ContextOccupancyComposition | undefined {
  const { context, request, toolDefinitions = [] } = input;
  const ranges =
    input.messageRanges ?? new Map<string, { before: number; after: number }>();
  if (!input.messageRanges) {
    const messages = serializeForLlm({
      ...context,
      messageRanges: ranges,
      activeReasoningByMessageId: input.activeReasoningByMessageId,
    });
    messages.push(...(input.tailDirectives ?? []));
    if (!isDeepStrictEqual(messages, request.messages)) return;
  }
  const requestTools = request.tools ?? [];
  if (
    toolDefinitions.length !== requestTools.length ||
    !toolDefinitions.every((def, i) => def.name === requestTools[i]?.name)
  )
    return;

  const weights: Record<WeightKey, number> = {
    "system-prompt": 0,
    "builtin-tools": 0,
    mcp: 0,
    skills: 0,
    "summarized-conversation": 0,
    "subagent-exchanges": 0,
    systemReminders: 0,
    user: 0,
    assistant: 0,
    replayedReasoning: 0,
    userAttachments: 0,
    toolCalls: 0,
    toolResults: 0,
    toolAttachments: 0,
    backgroundResults: 0,
  };
  const add = (key: WeightKey, value: unknown): void => {
    weights[key] += Math.max(
      0,
      Math.round(tokenCounter.estimateTokens(JSON.stringify(value))),
    );
  };

  const projection = request.settings?.conversationProjection;
  const definitions = new Map(
    toolDefinitions.map((def) => [def.name, def.source]),
  );
  const addTools = (tools: typeof requestTools): boolean => {
    for (const tool of tools) {
      const source = definitions.get(tool.name);
      if (!source) return false;
      add(toolBucket(source), tool);
    }
    return true;
  };
  if (!addTools(projection?.baseTools ?? requestTools)) return;
  for (const update of projection?.updates ?? []) {
    if (update.tools && !addTools(update.tools)) return;
    if (update.effort) add("systemReminders", { effort: update.effort });
  }

  // Correlate calls and results in the projected assistant turn, never by text.
  const names = new Map<string, string>();
  function count(message: ModelMessage, source?: MessageWithParts): void {
    if (message.role === "assistant") {
      names.clear();
      const { toolCalls, reasoningText, modelState, ...body } = message;
      if (body.content || !toolCalls?.length) add("assistant", body);
      for (const call of toolCalls ?? []) {
        names.set(call.callId, call.name);
        add(
          SUBAGENT_TOOL_NAMES.has(call.name)
            ? "subagent-exchanges"
            : "toolCalls",
          call,
        );
      }
      if (modelState)
        weights.replayedReasoning += estimateNativeStateTokens(
          modelState,
          tokenCounter,
        );
      else if (reasoningText) add("replayedReasoning", { reasoningText });
      return;
    }
    if (message.role === "tool") {
      const name = names.get(message.callId) ?? "";
      const key = SUBAGENT_TOOL_NAMES.has(name)
        ? "subagent-exchanges"
        : name === "skill" && !message.isError
          ? "skills"
          : "toolResults";
      add(key, messageForEstimation(message));
      weights[key === "toolResults" ? "toolAttachments" : key] +=
        mediaTokens(message);
      return;
    }
    if (!source) {
      add("systemReminders", messageForEstimation(message));
      return;
    }
    const parts = source.parts.filter(isActivePart);
    if (parts.some(isContextSummaryPart)) {
      add("summarized-conversation", messageForEstimation(message));
      return;
    }
    const key = inputBucket(source);
    weights[key === "user" ? "userAttachments" : key] += mediaTokens(message);
    // A single user message can mix ordinary text and injected skill bodies.
    const pieces = parts.flatMap((part) =>
      part.type === "text" && !part.ignored && part.text
        ? [
            {
              key: isSkillBodyPart(part)
                ? ("skills" as const)
                : isModelContextPart(part) || isSystemReminderPart(part)
                  ? ("systemReminders" as const)
                  : key,
              text: part.text,
            },
          ]
        : [],
    );
    if (source.info.role === "assistant") {
      // A serialized failure can append a host notice after the assistant text.
      add("systemReminders", messageForEstimation(message));
    } else if (pieces.some((part) => part.key !== pieces[0]?.key)) {
      for (const [index, part] of pieces.entries())
        add(
          part.key,
          index === 0 ? { role: message.role, content: part.text } : part.text,
        );
    } else add(pieces[0]?.key ?? key, messageForEstimation(message));
  }

  let index = 0;
  if (context.systemPrompt.trim())
    add("system-prompt", request.messages[index++]);
  for (const message of context.history) {
    const range = ranges.get(message.info.id);
    if (!range) continue;
    if (range.before !== index) return;
    while (index < range.after) count(request.messages[index++], message);
  }
  if (index + (input.tailDirectives?.length ?? 0) !== request.messages.length)
    return;
  for (const [offset, message] of (input.tailDirectives ?? []).entries())
    count(message, input.protectedInputs?.[offset]);
  return allocate(weights, input.currentTokens);
}

function toolBucket(source: ToolSource): "builtin-tools" | "mcp" | "skills" {
  switch (source) {
    case "mcp":
      return "mcp";
    case "skill":
      return "skills";
    case "builtin":
    case "module":
      return "builtin-tools";
  }
}
