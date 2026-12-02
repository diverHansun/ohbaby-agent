import { describe, expect, it } from "vitest";
import {
  nativeOutputForMessage,
  type ModelOrigin,
  type NativeOutput,
} from "./native-state.js";
import type { ModelMessage } from "./types.js";
import { normalizeReplayToolCallIds } from "./tool-call-id.js";

function round(
  ids: string[],
  modelState?: Extract<ModelMessage, { role: "assistant" }>["modelState"],
): ModelMessage[] {
  return [
    {
      role: "assistant",
      toolCalls: ids.map((callId) => ({
        callId,
        name: "read",
        argumentsJson: "{}",
      })),
      modelState,
    },
    ...ids.map((callId, index) => ({
      role: "tool" as const,
      callId,
      content: `result ${String(index)}`,
    })),
  ];
}

function nativeRound(callId: string, origin: ModelOrigin): ModelMessage[] {
  let output: NativeOutput;
  switch (origin.protocol) {
    case "anthropic":
      output = {
        protocol: origin.protocol,
        items: [
          {
            type: "thinking",
            thinking: "private",
            signature: "opaque signature",
          },
          { type: "tool_use", id: callId, name: "read", input: {} },
        ],
      };
      break;
    case "openai-responses":
      output = {
        protocol: origin.protocol,
        items: [
          {
            type: "reasoning",
            id: "rs",
            summary: [],
            encrypted_content: "opaque ciphertext",
          },
          {
            type: "function_call",
            id: "fc_item",
            call_id: callId,
            name: "read",
            arguments: "{}",
          },
        ],
      };
      break;
    case "openai-compatible":
      output = { protocol: origin.protocol, reasoningText: "opaque reasoning" };
  }
  return round([callId], {
    version: 1,
    estimate: { tokens: 1, source: "text" },
    origin,
    output,
  });
}

function callIds(messages: readonly ModelMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? (message.toolCalls ?? []).map((call) => call.callId)
      : [],
  );
}

describe.each(["openai-compatible", "anthropic", "openai-responses"] as const)(
  "tool ID replay to %s",
  (protocol) => {
    const origin: ModelOrigin = {
      provider: "custom",
      model: "fixture",
      endpoint: "http://localhost:1",
      protocol,
    };
    it("keeps legal IDs and pairs each result with its own occurrence across rounds", () => {
      const ids = [
        "keep-me",
        "functions.read:0",
        "a".repeat(70),
        "call_1|fc_a",
        "call_1|fc_b",
        "|fc_1",
        "call_0",
        "call_0",
      ];
      const messages = [...round(ids), ...round(["call_0"])];
      const normalized = normalizeReplayToolCallIds(messages, origin);
      const calls = callIds(normalized);
      expect(calls[0]).toBe("keep-me");
      expect(calls[6]).toBe("call_0");
      expect(new Set(calls).size).toBe(calls.length);
      for (const id of calls) {
        expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
        expect(id.length).toBeLessThanOrEqual(
          protocol === "openai-compatible" ? 40 : 64,
        );
      }
      if (protocol === "openai-responses") {
        expect(calls[3]).toMatch(/^call_1_[0-9a-f]+$/);
        expect(calls[5]).toMatch(/^tool_call_[0-9a-f]+$/);
      }
      expect(
        normalized.flatMap((message) =>
          message.role === "tool" ? [message.callId] : [],
        ),
      ).toEqual(calls);
      expect(callIds(messages)).toEqual([...ids, "call_0"]);
    });

    it("keeps paired native projections valid when two old native rounds reuse an ID", () => {
      const original = nativeRound("duplicate", origin);
      const history = [...original, ...nativeRound("duplicate", origin)];
      const normalized = normalizeReplayToolCallIds(history, origin);
      const [first, second] = callIds(normalized);
      expect(first).toBe("duplicate");
      expect(second).not.toBe(first);
      expect(normalized[3]).toEqual({ ...history[3], callId: second });
      const assistant = normalized[2];
      if (assistant.role !== "assistant") throw new Error("expected assistant");
      const output = nativeOutputForMessage(assistant, origin);
      if (output?.protocol === "openai-responses") {
        expect(output.items[0]).toMatchObject({
          encrypted_content: "opaque ciphertext",
        });
        expect(output.items[1]).toMatchObject({
          id: "fc_item",
          call_id: second,
        });
      } else if (output?.protocol === "anthropic") {
        expect(output.items[0]).toMatchObject({
          signature: "opaque signature",
        });
        expect(output.items[1]).toMatchObject({ id: second });
      } else {
        expect(output?.reasoningText).toBe("opaque reasoning");
      }
    });

    it("reserves a later native ID only when it actually collides, preserving native reasoning and result ownership", () => {
      const first = round(["call:a", "untouched"]);
      const [generated] = callIds(normalizeReplayToolCallIds(first, origin));
      for (const id of ["call_a", generated]) {
        const native = nativeRound(id, origin);
        const normalized = normalizeReplayToolCallIds(
          [...first, ...native],
          origin,
        );
        const [oldCall, unaffected, nativeCall] = callIds(normalized);
        expect(unaffected).toBe("untouched");
        if (id === generated) expect(oldCall).not.toBe(generated);
        else expect(oldCall).toBe(generated);
        expect(nativeCall).toBe(id);
        expect(normalized[1]).toEqual({ ...first[1], callId: oldCall });
        expect(normalized.at(-1)).toBe(native[1]);
        const assistant = normalized[first.length];
        expect(assistant).toBe(native[0]);
        if (assistant.role !== "assistant")
          throw new Error("expected assistant");
        expect(nativeOutputForMessage(assistant, origin)).toEqual(
          assistant.modelState?.output,
        );
      }
    });
  },
);
