import { createHash } from "node:crypto";
import {
  nativeOutputForMessage,
  sameModelOrigin,
  type ModelOrigin,
} from "./native-state.js";
import type { ModelMessage, ModelToolCall } from "./types.js";

type Assistant = Extract<ModelMessage, { role: "assistant" }>;

function isObject(value: unknown): boolean {
  return value !== null && typeof value === "object";
}

function replaceCalls(
  message: Assistant,
  toolCalls: ModelToolCall[],
  origin: ModelOrigin,
): Assistant {
  const state = message.modelState;
  if (
    !state ||
    !sameModelOrigin(state.origin, origin) ||
    origin.protocol === "openai-compatible"
  ) {
    return { ...message, toolCalls };
  }
  // Old native rounds can repeat an ID. Validate the original projection before
  // updating its paired fields; never reconstruct signed or opaque reasoning.
  const output = nativeOutputForMessage(message, origin);
  let index = 0;
  if (output?.protocol === "anthropic") {
    const items = output.items.map((item) =>
      item.type === "tool_use"
        ? { ...item, id: toolCalls[index++].callId }
        : item,
    );
    return {
      ...message,
      toolCalls,
      modelState: { ...state, output: { ...output, items } },
    };
  }
  if (output?.protocol === "openai-responses") {
    const items = output.items.map((item) =>
      item.type === "function_call"
        ? { ...item, call_id: toolCalls[index++].callId }
        : item,
    );
    return {
      ...message,
      toolCalls,
      modelState: { ...state, output: { ...output, items } },
    };
  }
  return { ...message, toolCalls };
}

/** Allocate IDs for this request only. Results consume occurrences within their own assistant round. */
export function normalizeReplayToolCallIds(
  messages: readonly ModelMessage[],
  origin: ModelOrigin,
): readonly ModelMessage[] {
  const nativeIds = new Set<string>();
  for (const message of messages) {
    // Direct callers can supply untyped history. Let the provider report the
    // original malformed request before doing any speculative ID rewrites.
    if (!isObject(message)) return messages;
    if (message.role !== "assistant") continue;
    const { modelState, toolCalls } = message;
    if (
      modelState !== undefined &&
      (!isObject(modelState) ||
        !isObject(modelState.origin) ||
        typeof modelState.origin.endpoint !== "string")
    )
      return messages;
    if (toolCalls === undefined) continue;
    if (!Array.isArray(message.toolCalls)) return messages;
    const native = modelState && sameModelOrigin(modelState.origin, origin);
    for (const call of toolCalls) {
      if (!isObject(call)) return messages;
      if (native) nativeIds.add(call.callId);
    }
  }

  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const maxLength = origin.protocol === "openai-compatible" ? 40 : 64;
  const allocate = (raw: string, native: boolean): string => {
    // Leave malformed values to the provider's original request validation.
    if (
      typeof raw !== "string" ||
      (origin.protocol === "openai-responses" && !raw.trim())
    )
      return raw;
    if (
      !used.has(raw) &&
      (native ||
        (!nativeIds.has(raw) &&
          raw.length <= maxLength &&
          /^[A-Za-z0-9_-]+$/.test(raw)))
    ) {
      used.add(raw);
      return raw;
    }
    const body =
      origin.protocol === "openai-responses" ? raw.split("|", 1)[0] : raw;
    const base = body.replace(/[^A-Za-z0-9_-]/g, "_") || "tool_call";
    const hash = createHash("sha256")
      .update(raw, "utf16le")
      .digest("hex")
      .slice(0, 8);
    let ordinal = nextSuffix.get(raw) ?? 1;
    let candidate: string;
    do {
      const suffix = ordinal === 1 ? `_${hash}` : `_${hash}_${String(ordinal)}`;
      candidate = base.slice(0, maxLength - suffix.length) + suffix;
      ordinal++;
    } while (nativeIds.has(candidate) || used.has(candidate));
    nextSuffix.set(raw, ordinal);
    used.add(candidate);
    return candidate;
  };

  const pending = new Map<string, string[]>();
  let changed: ModelMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    let mapped = message;
    if (message.role === "assistant") {
      pending.clear();
      if (!message.toolCalls?.length) continue;
      const native =
        !!message.modelState &&
        sameModelOrigin(message.modelState.origin, origin);
      let calls: ModelToolCall[] | undefined;
      for (const [position, call] of message.toolCalls.entries()) {
        const id = allocate(call.callId, native);
        const queue = pending.get(call.callId);
        if (queue) queue.push(id);
        else pending.set(call.callId, [id]);
        if (id !== call.callId) {
          calls ??= [...message.toolCalls];
          calls[position] = { ...call, callId: id };
        }
      }
      if (calls) mapped = replaceCalls(message, calls, origin);
    } else if (message.role === "tool") {
      const id = pending.get(message.callId)?.shift();
      if (id !== undefined && id !== message.callId)
        mapped = { ...message, callId: id };
    }
    if (mapped !== message) {
      changed ??= [...messages];
      changed[index] = mapped;
    }
  }
  return changed ?? messages;
}
