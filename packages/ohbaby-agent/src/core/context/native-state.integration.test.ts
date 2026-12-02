import { describe, expect, it } from "vitest";
import { serializeHistoryMessages } from "./serializer.js";
import type { ModelState, NativeOutput } from "ohbaby-llm";
import type { MessageWithParts, ToolPart } from "../message/types.js";

const state: ModelState = {
  version: 1,
  origin: {
    provider: "openai",
    model: "gpt-5.6-luna",
    protocol: "openai-responses",
    endpoint: "https://api.openai.com/v1",
  },
  output: {
    protocol: "openai-responses",
    items: [
      { type: "reasoning", id: "r1", summary: [], encrypted_content: "opaque" },
    ],
  },
  estimate: { tokens: 80, source: "reasoning" },
};
function history(modelState: ModelState = state): MessageWithParts[] {
  return [
    {
      info: {
        id: "m1",
        role: "assistant",
        agent: "test",
        sessionId: "s",
        time: { created: 1, completed: 2 },
        finish: "stop",
      },
      parts: [
        {
          id: "p1",
          messageId: "m1",
          sessionId: "s",
          orderIndex: 0,
          type: "model-state",
          modelState,
        },
      ],
    },
  ];
}
describe("native continuation history", () => {
  it("retains reasoning-only accepted state for the next user Run", () => {
    expect(serializeHistoryMessages(history())).toEqual([
      { role: "assistant", content: null, modelState: state },
    ]);
  });
  it.each(["anthropic", "openai-responses"] as const)(
    "migrates legacy tool names on a replay copy after validating the original %s projection",
    (protocol) => {
      const old = "mcp_s6_server_t70_" + "x".repeat(70);
      const current =
        "mcp_s6_server_t70_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_47c41c3b9188";
      const callId = "original:call";
      const input = { x: "y" };
      const output: NativeOutput =
        protocol === "anthropic"
          ? {
              protocol,
              items: [
                { type: "thinking", thinking: "signed", signature: "sig" },
                { type: "redacted_thinking", data: "opaque" },
                { type: "tool_use", id: callId, name: old, input },
              ],
            }
          : {
              protocol,
              items: [
                {
                  type: "reasoning",
                  id: "r1",
                  summary: [],
                  encrypted_content: "opaque",
                },
                {
                  type: "function_call",
                  id: "fc1",
                  call_id: callId,
                  name: old,
                  arguments: '{ "x": "y" }',
                },
              ],
            };
      const modelState: ModelState = {
        ...state,
        origin: { ...state.origin, protocol },
        output,
      };
      const base = { messageId: "m1", sessionId: "s" };
      const tool: ToolPart = {
        ...base,
        orderIndex: 1,
        id: "t",
        type: "tool",
        callId,
        tool: old,
        state: { status: "completed", input, output: "done" },
      };
      const persisted = history(modelState)[0];
      const message = { ...persisted, parts: [...persisted.parts, tool] };
      const original = structuredClone(message);
      const expectedCall = {
        callId,
        name: current,
        argumentsJson: JSON.stringify(input),
      };
      const expectedTool = { role: "tool", callId, content: "done" };
      const expectedAssistant = {
        role: "assistant",
        content: null,
        toolCalls: [expectedCall],
      };
      expect(
        serializeHistoryMessages([message], undefined, modelState.origin),
      ).toEqual([
        {
          ...expectedAssistant,
          modelState: {
            ...modelState,
            output: {
              ...output,
              items: output.items.map((item) =>
                item.type === "tool_use" || item.type === "function_call"
                  ? { ...item, name: current }
                  : item,
              ),
            },
          },
        },
        expectedTool,
      ]);
      expect(serializeHistoryMessages([{ ...message, parts: [tool] }])).toEqual(
        [expectedAssistant, expectedTool],
      );
      // Both spellings map to the same name. The original mismatch must still fail.
      expect(() =>
        serializeHistoryMessages([
          {
            ...message,
            parts: [...persisted.parts, { ...tool, tool: current }],
          },
        ]),
      ).toThrow(/projection/);
      expect(message).toEqual(original);
    },
  );

  it("never revives compacted native state", () => {
    const messages = history();
    messages[0] = {
      ...messages[0],
      parts: messages[0].parts.map((part) => ({
        ...part,
        time: { compacted: 3 },
      })),
    };
    expect(serializeHistoryMessages(messages)).toEqual([]);
  });
  it("does not replay an uncommitted native collection", () => {
    const messages = history();
    messages[0] = {
      ...messages[0],
      info: { ...messages[0].info, time: { created: 1 } },
    };
    expect(serializeHistoryMessages(messages)).toEqual([]);
  });
});
