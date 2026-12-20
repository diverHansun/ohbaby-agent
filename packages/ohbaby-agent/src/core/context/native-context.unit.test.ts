import type { AssembledContext, ContextOccupancyComposition } from "./types.js";
import { describe, expect, it } from "vitest";
import type { ModelState, ModelOrigin } from "ohbaby-llm";
import type { MessageWithParts } from "../message/index.js";
import { serializeForLlm, serializeHistoryMessages } from "./serializer.js";
import {
  estimatePreparedRequestHeuristic,
  estimateContextOccupancyComposition,
} from "./token-estimation.js";
import {
  estimateHistoryForCompaction,
  findCutPoint,
} from "./compaction-policy.js";

const origin: ModelOrigin = {
  provider: "openai",
  model: "fixture",
  protocol: "openai-responses",
  endpoint: "https://fixture.invalid/v1",
};
function state(cipher = "opaque", tokens = 80): ModelState {
  return {
    version: 1,
    origin,
    estimate: { tokens, source: "reasoning" },
    output: {
      protocol: "openai-responses",
      items: [
        {
          type: "reasoning",
          id: "r1",
          summary: [{ type: "summary_text", text: "summary" }],
          encrypted_content: cipher,
        },
        { type: "reasoning", id: "r2", summary: [], encrypted_content: cipher },
      ],
    },
  };
}
function nativeMessage(pending = false, toolName = "lookup"): MessageWithParts {
  const modelState = state();
  if (modelState.output.protocol !== "openai-responses")
    throw new Error("fixture protocol");
  modelState.output.items.push({
    type: "function_call",
    id: "fc1",
    call_id: "call1",
    name: toolName,
    arguments: "{}",
    status: "completed",
  });
  return {
    info: {
      id: "m1",
      role: "assistant",
      agent: "test",
      sessionId: "s",
      finish: "tool_calls",
      time: { created: 1, completed: 2 },
    },
    parts: [
      {
        id: "native",
        type: "model-state",
        modelState,
        messageId: "m1",
        sessionId: "s",
        orderIndex: 0,
      },
      {
        id: "tool",
        type: "tool",
        tool: toolName,
        callId: "call1",
        state: pending
          ? { status: "pending", input: {}, raw: "{}" }
          : { status: "completed", input: {}, output: "result".repeat(100) },
        messageId: "m1",
        sessionId: "s",
        orderIndex: 1,
      },
    ],
  };
}
function textMessage(
  id: string,
  role: "user" | "assistant",
  text = "hello",
): MessageWithParts {
  return {
    info: { id, role, agent: "test", sessionId: "s", time: { created: 3 } },
    parts: [
      {
        id: `${id}-part`,
        messageId: id,
        sessionId: "s",
        orderIndex: 0,
        type: "text",
        text,
      },
    ],
  };
}
const counter = { estimateTokens: (text: string): number => text.length };

describe("native request occupancy", () => {
  it("uses the same native replay estimate for history and request, ignoring display copies and ciphertext length", () => {
    const history = [nativeMessage()];
    const estimate = (): number =>
      estimateHistoryForCompaction(history, counter, origin);
    const expected = estimatePreparedRequestHeuristic(
      {
        messages: serializeHistoryMessages(history, undefined, origin),
        tools: undefined,
      },
      counter,
    );
    expect(estimate()).toBe(expected);
    history[0] = {
      ...history[0],
      parts: [
        ...history[0].parts,
        {
          type: "reasoning",
          text: "display-only ".repeat(1000),
          id: "display",
          messageId: "m1",
          sessionId: "s",
          orderIndex: 2,
        },
      ],
    };
    const native = history[0].parts[0];
    if (
      native.type !== "model-state" ||
      native.modelState.output.protocol !== "openai-responses"
    )
      throw new Error("fixture");
    for (const item of native.modelState.output.items) {
      if (item.type === "reasoning")
        item.encrypted_content = "cipher".repeat(10_000);
    }
    expect(estimate()).toBe(expected);
  });
  it.each([0, 80])(
    "counts one opaque response proxy of %i plus readable reasoning once",
    (tokens) => {
      const baseline = estimatePreparedRequestHeuristic(
        { messages: [{ role: "assistant", content: null }], tools: undefined },
        counter,
      );
      const count = (cipher: string): number =>
        estimatePreparedRequestHeuristic(
          {
            messages: [
              {
                role: "assistant",
                content: null,
                modelState: state(cipher, tokens),
              },
            ],
            tools: undefined,
          },
          counter,
        );
      expect(count("short")).toBe(baseline + tokens + 7);
      expect(count("x".repeat(50000))).toBe(baseline + tokens + 7);
    },
  );
  it("counts readable thinking once and never estimates signature characters", () => {
    const modelState: ModelState = {
      version: 1,
      origin: { ...origin, protocol: "anthropic" },
      estimate: { tokens: 500, source: "output" },
      output: {
        protocol: "anthropic",
        items: [
          {
            type: "thinking",
            thinking: "visible",
            signature: "signature".repeat(1000),
          },
        ],
      },
    };
    const baseline = estimatePreparedRequestHeuristic(
      { messages: [{ role: "assistant", content: null }], tools: undefined },
      counter,
    );
    expect(
      estimatePreparedRequestHeuristic(
        {
          messages: [{ role: "assistant", content: null, modelState }],
          tools: undefined,
        },
        counter,
      ),
    ).toBe(baseline + 7);
  });
});

describe("native source and compaction boundaries", () => {
  it.each([
    { model: "other" },
    { provider: "other" },
    { endpoint: "https://other.invalid/v1" },
    { protocol: "anthropic" as const },
  ])(
    "drops private state while preserving completed public tool history on source change: %j",
    (change) => {
      const projected = serializeHistoryMessages([nativeMessage()], undefined, {
        ...origin,
        ...change,
      });
      expect(projected).toEqual([
        {
          role: "assistant",
          content: null,
          toolCalls: [{ callId: "call1", name: "lookup", argumentsJson: "{}" }],
        },
        { role: "tool", callId: "call1", content: "result".repeat(100) },
      ]);
      expect(JSON.stringify(projected)).not.toContain("opaque");
    },
  );
  it("rejects a source change with an unfinished native tool roundtrip", () => {
    expect(() =>
      serializeHistoryMessages([nativeMessage(true)], undefined, {
        ...origin,
        model: "other",
      }),
    ).toThrow(/unfinished|pending|source/u);
  });
  it("never summarizes an unfinished native roundtrip even before later visible messages", () => {
    const history = [
      textMessage("u0", "user", "old".repeat(100)),
      nativeMessage(true),
      textMessage("a2", "assistant", "tail".repeat(100)),
    ];
    const cut = findCutPoint({
      history,
      keepRecentTokens: 1,
      tokenCounter: counter,
    });
    expect(cut.firstKeptIndex).toBe(1);
    expect(cut.keptMessages.some((message) => message.info.id === "m1")).toBe(
      true,
    );
  });
});

it("uses native occupancy when choosing a summary boundary", () => {
  const native = nativeMessage();
  const history = [
    textMessage("old", "user", "old".repeat(20)),
    native,
    textMessage("new", "user", "new"),
  ];
  const cut = findCutPoint({
    history,
    keepRecentTokens: 900,
    tokenCounter: counter,
  });
  // Public text is under 900 characters, but the actual native request adds the opaque allowance.
  expect(cut.firstKeptIndex).toBeGreaterThan(0);
});

it("counts distinct Chat reasoning text and summary without double-counting mirrored text details", () => {
  const baseline = estimatePreparedRequestHeuristic(
    { messages: [{ role: "assistant", content: null }], tools: undefined },
    counter,
  );
  const modelState: ModelState = {
    version: 1,
    origin: { ...origin, protocol: "openai-compatible" },
    estimate: { source: "output", tokens: 100 },
    output: {
      protocol: "openai-compatible",
      reasoningText: "full",
      reasoningDetails: [{ type: "reasoning.summary", summary: "brief" }],
    },
  };
  expect(
    estimatePreparedRequestHeuristic(
      {
        messages: [{ role: "assistant", content: null, modelState }],
        tools: undefined,
      },
      counter,
    ),
  ).toBe(baseline + 10);
  if (modelState.output.protocol !== "openai-compatible")
    throw new Error("fixture protocol");
  modelState.output.reasoningDetails = [
    { type: "reasoning.text", text: "full" },
    { type: "reasoning.summary", summary: "brief" },
  ];
  expect(
    estimatePreparedRequestHeuristic(
      {
        messages: [{ role: "assistant", content: null, modelState }],
        tools: undefined,
      },
      counter,
    ),
  ).toBe(baseline + 10);
});

it("does not count a visible reasoning convenience field twice when native state already replays it", () => {
  const modelState: ModelState = {
    version: 1,
    origin: { ...origin, protocol: "openai-compatible" },
    estimate: { source: "text", tokens: 7 },
    output: { protocol: "openai-compatible", reasoningText: "visible" },
  };
  const baseline = estimatePreparedRequestHeuristic(
    { messages: [{ role: "assistant", content: null }], tools: undefined },
    counter,
  );
  expect(
    estimatePreparedRequestHeuristic(
      {
        messages: [
          {
            role: "assistant",
            content: null,
            modelState,
            reasoningText: "visible",
          },
        ],
        tools: undefined,
      },
      counter,
    ),
  ).toBe(baseline + 7);
});

describe("native occupancy provenance", () => {
  function context(
    toolName: string,
  ): AssembledContext & { history: MessageWithParts[] } {
    return {
      history: [nativeMessage(false, toolName)],
      modelOrigin: origin,
      systemPrompt: "",
      sessionId: "s",
      isSubagent: false,
      assembledAt: 1,
      hasSummary: false,
    };
  }
  it.each(["subagent_run", "subagent_status", "subagent_close"])(
    "attributes native %s exchanges without changing replay",
    (toolName) => {
      const assembled = context(toolName);
      const messages = serializeForLlm(assembled);
      const before = JSON.stringify(messages);
      const composition = estimateContextOccupancyComposition(
        {
          context: assembled,
          request: { messages, tools: undefined },
        },
        counter,
      );
      expect(composition?.["subagent-exchanges"]).toBeGreaterThan(600);
      expect(composition?.conversation).toBeGreaterThanOrEqual(87);
      expect(composition?.conversation).toBeLessThan(300);
      expect(JSON.stringify(messages)).toBe(before);
    },
  );
  it("separates ordinary content and tools from delegation, adding one proxy", () => {
    const assembled = context("subagent_run");
    const message = assembled.history[0];
    const native = message.parts.find((part) => part.type === "model-state");
    if (
      native?.type !== "model-state" ||
      native.modelState.output.protocol !== "openai-responses"
    )
      throw new Error("fixture");
    native.modelState.output.items.push(
      {
        type: "message",
        id: "text",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "ordinary explanation",
            annotations: [],
          },
        ],
      },
      {
        type: "function_call",
        id: "fc2",
        call_id: "ordinary",
        name: "read",
        arguments: "{}",
        status: "completed",
      },
    );
    assembled.history[0] = {
      ...message,
      parts: [
        ...message.parts,
        {
          type: "text",
          id: "text",
          text: "ordinary explanation",
          messageId: "m1",
          sessionId: "s",
          orderIndex: 2,
        },
        {
          type: "tool",
          id: "ordinary",
          callId: "ordinary",
          tool: "read",
          state: { status: "completed", input: {}, output: "ordinary result" },
          messageId: "m1",
          sessionId: "s",
          orderIndex: 3,
        },
      ],
    };
    const measure = (): ContextOccupancyComposition | undefined =>
      estimateContextOccupancyComposition(
        {
          context: assembled,
          request: { messages: serializeForLlm(assembled), tools: undefined },
        },
        counter,
      );
    const withProxy = measure();
    native.modelState.estimate.tokens = 0;
    const withoutProxy = measure();
    expect(withProxy?.conversation).toBe(
      (withoutProxy?.conversation ?? 0) + 80,
    );
    expect(withProxy?.["subagent-exchanges"]).toBe(
      withoutProxy?.["subagent-exchanges"],
    );
    const subagentCall = {
      callId: "call1",
      name: "subagent_run",
      argumentsJson: "{}",
    };
    const result = {
      role: "tool",
      callId: "call1",
      content: "result".repeat(100),
    };
    expect(withProxy?.["subagent-exchanges"]).toBe(
      JSON.stringify(subagentCall).length + JSON.stringify(result).length,
    );
    const detail = withoutProxy?.breakdown;
    expect(detail?.messages.replayedReasoning).toBe("summary".length);
    expect(detail?.messages.assistant).toBe(
      JSON.stringify({ role: "assistant", content: "ordinary explanation" })
        .length,
    );
    expect(detail?.toolActivity.toolCalls).toBe(
      JSON.stringify({ callId: "ordinary", name: "read", argumentsJson: "{}" })
        .length,
    );
    expect(detail?.toolActivity.toolResults).toBe(
      JSON.stringify({
        role: "tool",
        callId: "ordinary",
        content: "ordinary result",
      }).length,
    );
  });
  it.each(["estimate", "cipher"])(
    "rejects composition with mismatched native %s",
    (change) => {
      const assembled = context("lookup");
      const messages = structuredClone(serializeForLlm(assembled));
      for (const message of messages) {
        if (message.role !== "assistant" || message.modelState === undefined)
          continue;
        if (change === "estimate") message.modelState.estimate.tokens += 1;
        else if (message.modelState.output.protocol === "openai-responses") {
          const item = message.modelState.output.items[0];
          if (item.type === "reasoning") item.encrypted_content = "different";
        }
      }
      expect(
        estimateContextOccupancyComposition(
          { context: assembled, request: { messages, tools: undefined } },
          counter,
        ),
      ).toBeUndefined();
    },
  );
});

describe("reminder anchor projection", () => {
  function reminder(anchor: string): MessageWithParts {
    const base = textMessage(
      "reminder",
      "user",
      "<system-reminder>state</system-reminder>",
    );
    return {
      ...base,
      parts: base.parts.map((part) => ({
        ...part,
        synthetic: true,
        metadata: {
          kind: "system-reminder:v1",
          reminderType: "environment",
          key: "state",
          anchorAssistantId: anchor,
        },
      })),
    };
  }
  it("hides native-only owners after a source switch and retains visible failure owners", async () => {
    const { arrangeReminderHistory } = await import("./reminder-history.js");
    const owner = nativeMessage();
    const nativeOnly = {
      ...owner,
      parts: [{ ...owner.parts[0], modelState: state() }],
    } as MessageWithParts;
    expect(
      arrangeReminderHistory([reminder("m1"), nativeOnly], undefined, {
        ...origin,
        model: "other",
      }).map((m) => m.info.id),
    ).not.toContain("reminder");
    expect(
      arrangeReminderHistory(
        [reminder("m1"), nativeOnly],
        undefined,
        origin,
      ).map((m) => m.info.id),
    ).toEqual(["reminder", "m1"]);
    const base = textMessage("failed", "assistant", "partial response");
    if (base.info.role !== "assistant") throw new Error("fixture");
    const failed: MessageWithParts = {
      ...base,
      info: {
        ...base.info,
        finish: "error",
        error: { name: "MessageOutputLengthError" },
      },
    };
    expect(
      arrangeReminderHistory([failed, reminder("failed")]).map(
        (m) => m.info.id,
      ),
    ).toEqual(["reminder", "failed"]);
    const active = reminder("failed");
    const inactive = {
      ...active,
      parts: active.parts.map((part) => ({ ...part, time: { compacted: 5 } })),
    };
    expect(
      arrangeReminderHistory([failed, inactive]).map((m) => m.info.id),
    ).toEqual(["failed"]);
  });
  it("keeps all reminders with their owner at a compaction boundary", async () => {
    const { arrangeReminderHistory } = await import("./reminder-history.js");
    const owner = textMessage("owner", "assistant", "answer");
    const first = reminder("owner");
    const second = { ...first, info: { ...first.info, id: "second-reminder" } };
    const arranged = arrangeReminderHistory([
      textMessage("old", "user", "x".repeat(1000)),
      owner,
      reminder("owner"),
      second,
    ]);
    const cut = findCutPoint({
      history: arranged,
      keepRecentTokens: 1,
      tokenCounter: counter,
    });
    expect(cut.firstKeptIndex).toBe(1);
    expect(cut.keptMessages.map((message) => message.info.id)).toEqual([
      "reminder",
      "second-reminder",
      "owner",
    ]);
  });
});
