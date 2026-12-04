import { afterEach, describe, expect, it, vi } from "vitest";
import { streamResponse as streamModelResponse } from "../client/streaming.js";
import type { StreamingResponse } from "../client/types.js";
import { resolveRequestReasoning } from "./reasoning.js";
import { createAnthropicProvider } from "./anthropic.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  ModelMessage,
} from "./types.js";

type WireEvent = Record<string, unknown>;
const request: InterfaceProviderRequest = {
  model: "claude-fixture",
  messages: [{ role: "user", content: "fixture" }],
  temperature: 0,
  maxTokens: 4096,
  promptCache: { strategy: "observe-only", reason: "fixture" },
};
const start = (): WireEvent => ({
  type: "message_start",
  message: {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    model: request.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 0 },
  },
});
const terminal = (reason = "tool_use"): WireEvent[] => [
  {
    type: "message_delta",
    delta: { stop_reason: reason, stop_sequence: null },
    usage: { output_tokens: 5 },
  },
  { type: "message_stop" },
];
function block(
  index: number,
  content: Record<string, unknown>,
  deltas: Record<string, unknown>[] = [],
): WireEvent[] {
  return [
    { type: "content_block_start", index, content_block: content },
    ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
    { type: "content_block_stop", index },
  ];
}
function fixture(events: WireEvent[]): {
  provider: ReturnType<typeof createAnthropicProvider>;
  bodies: Record<string, unknown>[];
} {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: unknown, init: RequestInit) => {
      if (typeof init.body !== "string")
        throw new Error("Expected SDK JSON request body");
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      const sse = events
        .map(
          (event) =>
            `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join("");
      return Promise.resolve(
        new Response(sse, {
          headers: { "content-type": "text/event-stream" },
        }),
      );
    }),
  );
  const provider = createAnthropicProvider({
    id: "fixture",
    apiKey: "local-fixture",
    baseUrl: "http://fixture.invalid",
  });
  return { provider, bodies };
}
async function collect(
  provider: ReturnType<typeof createAnthropicProvider>,
  input = request,
): Promise<InterfaceProviderStreamEvent[]> {
  const frames: InterfaceProviderStreamEvent[] = [];
  for await (const frame of await provider.streamResponse(input))
    frames.push(frame);
  return frames;
}
function nativeOutput(frames: InterfaceProviderStreamEvent[]): unknown {
  return frames
    .map((frame) => Reflect.get(frame, "nativeOutput"))
    .find((value) => value !== undefined);
}
function toolArguments(frames: InterfaceProviderStreamEvent[]): string {
  return frames
    .flatMap((frame) => frame.toolCallDeltas ?? [])
    .map((delta) => delta.argumentsDelta ?? "")
    .join("");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Anthropic native continuation through SDK SSE", () => {
  it.each([0, 4, 6])(
    "retains thinking token subset %s without adding it to billed output",
    async (thinking_tokens) => {
      const ending = terminal("end_turn");
      ending[0].usage = {
        output_tokens: 5,
        output_tokens_details: { thinking_tokens },
      };
      const { provider } = fixture([
        start(),
        ...block(0, {
          type: "thinking",
          thinking: "private",
          signature: "signed",
        }),
        ...ending,
      ]);
      const frames = await collect(provider);
      expect(
        frames.find((frame) => frame.reasoningTokens !== undefined)
          ?.reasoningTokens,
      ).toBe(thinking_tokens <= 5 ? thinking_tokens : undefined);
      expect(frames.find((frame) => frame.finishReason)?.tokenUsage).toEqual({
        inputTokens: 12,
        outputTokens: 5,
        totalTokens: 17,
        ...(thinking_tokens <= 5 ? { reasoningTokens: thinking_tokens } : {}),
      });
    },
  );

  it.each(["text and thinking", "thinking only", "empty only"])(
    "marks the last eligible prefix and omits empty native text for %s",
    async (kind) => {
      const { provider, bodies } = fixture([start(), ...terminal("end_turn")]);
      const hasText = kind === "text and thinking";
      const signed = {
        type: "thinking" as const,
        thinking: "private",
        signature: "opaque-signature\ud800",
      };
      const marker = { cache_control: { type: "ephemeral" } };
      const summary = { type: "text" as const, text: "Summarize" };
      await collect(provider, {
        ...request,
        promptCache: {
          strategy: "anthropic-explicit-last-block",
          reason: "fixture",
          messageBoundary: 1,
        },
        messages: [
          ...request.messages,
          {
            role: "assistant",
            content: hasText ? "accepted" : "",
            modelState: {
              version: 1,
              origin: {
                provider: "fixture",
                model: request.model,
                protocol: "anthropic",
                endpoint: "http://fixture.invalid",
              },
              output: {
                protocol: "anthropic",
                items: [
                  ...(hasText
                    ? [{ type: "text" as const, text: "accepted" }]
                    : []),
                  ...(kind === "empty only" ? [] : [signed]),
                  { type: "text", text: "" },
                ],
              },
              estimate: { tokens: 5, source: "output" },
            },
          },
          { role: "user", content: summary.text },
        ],
      });
      const previous = { type: "text", text: "fixture", ...marker };
      if (kind === "empty only") {
        expect(bodies[0]?.messages).toEqual([
          { role: "user", content: [previous, summary] },
        ]);
      } else {
        expect(bodies[0]?.messages).toEqual([
          { role: "user", content: hasText ? "fixture" : [previous] },
          {
            role: "assistant",
            content: [
              ...(hasText
                ? [{ type: "text", text: "accepted", ...marker }]
                : []),
              signed,
            ],
          },
          { role: "user", content: summary.text },
        ]);
      }
    },
  );

  it.each([
    {
      enabled: true,
      wire: "anthropic-adaptive" as const,
      effort: "medium",
      expected: {
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" },
      },
    },
    {
      enabled: true,
      wire: "anthropic-budget" as const,
      effort: "high",
      expected: { thinking: { type: "enabled", budget_tokens: 2048 } },
    },
    {
      enabled: false,
      wire: "anthropic-adaptive" as const,
      effort: "high",
      expected: { thinking: { type: "disabled" } },
    },
  ])(
    "sends resolved $wire enabled=$enabled and preserves cache policy",
    async ({ enabled, wire, effort, expected }) => {
      const { provider, bodies } = fixture([start(), ...terminal("end_turn")]);
      const reasoning = resolveRequestReasoning({
        provider: "fixture",
        baseUrl: "http://fixture.invalid",
        interfaceProvider: "anthropic",
        model: request.model,
        maxTokens: request.maxTokens,
        reasoning: { enabled, effort },
        modelProfiles: [
          {
            model: request.model,
            provider: "fixture",
            contextWindowTokens: 100000,
            reasoningCapabilities: {
              mode: "effort",
              wire,
              supportsDisabled: true,
              efforts: ["medium", "high"],
              budgets: { high: 2048 },
              temperature: "disabled-only",
            },
          },
        ],
      });
      await collect(provider, {
        ...request,
        temperature: undefined,
        reasoning,
        promptCache: {
          strategy: "anthropic-top-level-auto",
          reason: "fixture",
        },
        messages: [
          { role: "system", content: "Stable instructions" },
          ...request.messages,
        ],
      });
      expect(bodies[0]).toMatchObject({
        ...expected,
        cache_control: { type: "ephemeral" },
        system: [
          {
            type: "text",
            text: "Stable instructions",
            cache_control: { type: "ephemeral" },
          },
        ],
      });
      expect(bodies[0]).not.toHaveProperty("temperature");
      if (!enabled) expect(bodies[0]).not.toHaveProperty("output_config");
    },
  );

  it.each([
    {
      name: "empty initial object without deltas",
      input: {},
      deltas: [],
      expected: {},
    },
    {
      name: "empty initial object with empty delta",
      input: {},
      deltas: [""],
      expected: {},
    },
    {
      name: "complete initial object without deltas",
      input: { city: "Taipei" },
      deltas: [],
      expected: { city: "Taipei" },
    },
    {
      name: "fragmented JSON replaces initial empty object",
      input: {},
      deltas: ['{"city":', '"Taipei"}'],
      expected: { city: "Taipei" },
    },
  ])("retains $name", async ({ input, deltas, expected }) => {
    const { provider } = fixture([
      start(),
      ...block(
        0,
        { type: "tool_use", id: "call_fixture", name: "lookup", input },
        deltas.map((partial_json) => ({
          type: "input_json_delta",
          partial_json,
        })),
      ),
      ...terminal(),
    ]);
    const frames = await collect(provider);
    expect(JSON.parse(toolArguments(frames))).toEqual(expected);
    expect(nativeOutput(frames)).toEqual({
      protocol: "anthropic",
      items: [
        {
          type: "tool_use",
          id: "call_fixture",
          name: "lookup",
          input: expected,
        },
      ],
    });
    expect(frames.find((frame) => frame.finishReason)).toMatchObject({
      finishReason: "tool_calls",
      rawFinishReason: "tool_use",
      tokenUsage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 },
    });
  });

  it.each([
    { input: {}, deltas: [], expected: {} },
    { input: {}, deltas: [""], expected: {} },
    { input: { city: "Taipei" }, deltas: [], expected: { city: "Taipei" } },
    {
      input: null,
      deltas: ['\uFEFF{"city":"Osaka"}'],
      expected: { city: "Osaka" },
    },
    { input: [], deltas: [], expected: {}, errorRaw: "[]" },
    { input: "city", deltas: [], expected: {}, errorRaw: '"city"' },
    { input: 1, deltas: [], expected: {}, errorRaw: "1" },
    { input: null, deltas: [], expected: {}, errorRaw: "null" },
    { input: { city: "Taipei" }, deltas: ["{"], expected: {}, errorRaw: "{" },
    { input: {}, deltas: ["[]"], expected: {}, errorRaw: "[]" },
  ])(
    "resolves initial input and deltas only after SDK exhaustion: %j",
    async ({ input, deltas, expected, errorRaw }) => {
      const { provider } = fixture([
        start(),
        ...block(
          0,
          { type: "tool_use", id: "call_fixture", name: "", input },
          deltas.map((partial_json) => ({
            type: "input_json_delta",
            partial_json,
          })),
        ),
        ...terminal(),
      ]);
      let final: StreamingResponse | undefined;
      for await (const frame of streamModelResponse(
        {
          provider,
          config: {
            provider: "fixture",
            model: request.model,
            baseUrl: "http://fixture.invalid",
            interfaceProvider: "anthropic",
            maxTokens: request.maxTokens,
            modelProfiles: [
              {
                model: request.model,
                contextWindowTokens: 100000,
                reasoningCapabilities: {
                  mode: "effort",
                  wire: "anthropic-adaptive",
                  supportsDisabled: true,
                  efforts: ["medium"],
                  temperature: "disabled-only",
                },
              },
            ],
          },
        },
        request.messages,
        { retry: { maxRetriesPerStep: 0 } },
      ))
        final = frame;
      expect(final?.parsedToolCalls).toEqual([
        {
          callId: "call_fixture",
          name: "",
          arguments: expected,
          ...(errorRaw === undefined
            ? {}
            : {
                parseError:
                  errorRaw === "{"
                    ? "Invalid JSON in tool arguments."
                    : "Tool arguments must be a JSON object.",
                rawArgumentsExcerpt: errorRaw,
              }),
        },
      ]);
      expect(final?.modelState?.output).toMatchObject({
        items: [{ type: "tool_use", name: "", input: expected }],
      });
      expect(final?.tokenUsage).toMatchObject({
        inputTokens: 12,
        outputTokens: 5,
        totalTokens: 17,
      });
    },
  );

  it("keeps interleaved tool argument streams separate and ordered", async () => {
    const { provider } = fixture([
      start(),
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "call_a",
          name: "lookup",
          input: {},
        },
      },
      {
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "tool_use",
          id: "call_b",
          name: "lookup",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"city":' },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '"Taipei"}' },
      },
      { type: "content_block_stop", index: 0 },
      ...terminal(),
    ]);
    const frames = await collect(provider);
    const deltas = frames.flatMap((frame) => frame.toolCallDeltas ?? []);
    expect(
      JSON.parse(
        deltas
          .filter((delta) => delta.index === 0)
          .map((delta) => delta.argumentsDelta ?? "")
          .join(""),
      ),
    ).toEqual({ city: "Taipei" });
    expect(
      JSON.parse(
        deltas
          .filter((delta) => delta.index === 1)
          .map((delta) => delta.argumentsDelta ?? "")
          .join(""),
      ),
    ).toEqual({ city: "Paris" });
    expect(nativeOutput(frames)).toEqual({
      protocol: "anthropic",
      items: [
        {
          type: "tool_use",
          id: "call_a",
          name: "lookup",
          input: { city: "Taipei" },
        },
        {
          type: "tool_use",
          id: "call_b",
          name: "lookup",
          input: { city: "Paris" },
        },
      ],
    });
  });

  it("preserves ordered thinking, signature, redacted data, text and tools in next request", async () => {
    const items = [
      {
        type: "thinking",
        thinking: "Private reasoning",
        signature: "opaque-signature",
      },
      { type: "text", text: "Checking." },
      { type: "redacted_thinking", data: "opaque-redacted" },
      {
        type: "tool_use",
        id: "call_fixture",
        name: "odd.tool",
        input: { city: "Taipei" },
      },
    ];
    const { provider, bodies } = fixture([
      start(),
      ...block(0, { type: "thinking", thinking: "", signature: "" }, [
        { type: "thinking_delta", thinking: "Private reasoning" },
        { type: "signature_delta", signature: "opaque-signature" },
      ]),
      ...block(1, { type: "text", text: "" }, [
        { type: "text_delta", text: "Checking." },
      ]),
      ...block(2, items[2]),
      ...block(3, items[3]),
      ...terminal(),
    ]);
    const frames = await collect(provider);
    expect(nativeOutput(frames)).toEqual({ protocol: "anthropic", items });
    expect(frames.map((frame) => frame.textDelta ?? "").join("")).toBe(
      "Checking.",
    );
    expect(
      JSON.stringify(
        frames.filter((frame) => !Reflect.has(frame, "nativeOutput")),
      ),
    ).not.toContain("opaque-");
    const assistant = {
      role: "assistant",
      content: "Checking.",
      toolCalls: [
        {
          callId: "call_fixture",
          name: "odd.tool",
          argumentsJson: '{"city":"Taipei"}',
        },
      ],
      modelState: {
        version: 1,
        origin: {
          provider: "fixture",
          model: request.model,
          protocol: "anthropic",
          endpoint: "http://fixture.invalid",
        },
        output: nativeOutput(frames),
        estimate: { tokens: 32, source: "output" },
      },
    } as unknown as ModelMessage;
    await collect(provider, {
      ...request,
      messages: [
        ...request.messages,
        assistant,
        { role: "tool", callId: "call_fixture", content: "Sunny" },
      ],
    });
    expect(bodies[1]?.messages).toEqual([
      { role: "user", content: "fixture" },
      {
        role: "assistant",
        content: [...items.slice(0, -1), { ...items[3], name: "odd_tool" }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_fixture",
            content: "Sunny",
          },
        ],
      },
    ]);
  });

  it("rejects conflicting complete initial tool input and nonempty deltas", async () => {
    const { provider } = fixture([
      start(),
      ...block(
        0,
        {
          type: "tool_use",
          id: "call_fixture",
          name: "lookup",
          input: { city: "Paris" },
        },
        [{ type: "input_json_delta", partial_json: '{"city":"Taipei"}' }],
      ),
      ...terminal(),
    ]);
    await expect(collect(provider)).rejects.toThrow();
  });

  it("accepts a signature completed after block stop and before message stop", async () => {
    const { provider } = fixture([
      start(),
      ...block(0, { type: "thinking", thinking: "private", signature: "" }),
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "late-signature" },
      },
      ...terminal("end_turn"),
    ]);
    const frames = await collect(provider);
    expect(nativeOutput(frames)).toEqual({
      protocol: "anthropic",
      items: [
        { type: "thinking", thinking: "private", signature: "late-signature" },
      ],
    });
  });

  it("keeps a tool call replayable when the preceding thinking block is unsigned", async () => {
    const tool = { type: "tool_use", id: "tool-1", name: "read", input: {} };
    const { provider } = fixture([
      start(),
      ...block(0, { type: "thinking", thinking: "", signature: "" }, [
        { type: "thinking_delta", thinking: "visible" },
      ]),
      ...block(1, tool),
      ...terminal("tool_use"),
    ]);
    const frames = await collect(provider);
    expect(
      frames.flatMap((event) => event.toolCallDeltas ?? []),
    ).toContainEqual({ index: 1, id: "tool-1", name: "read" });
    expect(nativeOutput(frames)).toEqual({
      protocol: "anthropic",
      items: [tool],
    });
  });
  it.each([
    [],
    [{ type: "thinking", thinking: "other", signature: "signed" }],
    [{ type: "redacted_thinking", data: "opaque" }],
  ])(
    "rejects unsigned-only output or incomplete signed history",
    async (...extra) => {
      const { provider } = fixture([
        start(),
        ...block(0, { type: "thinking", thinking: "private", signature: "" }),
        ...extra.flatMap((value, n) => block(n + 1, value)),
        ...terminal("end_turn"),
      ]);
      await expect(collect(provider)).rejects.toThrow();
    },
  );

  it("distinguishes a completed window stop from a disconnect after the stop reason", async () => {
    const events = [
      start(),
      ...block(0, { type: "text", text: "partial" }),
      ...terminal("model_context_window_exceeded"),
    ];
    const frames = await collect(fixture(events).provider);
    expect(frames.at(-1)).toMatchObject({
      finishReason: "length",
      rawFinishReason: "model_context_window_exceeded",
      tokenUsage: { inputTokens: 12, outputTokens: 5 },
    });
    expect(frames.some((frame) => frame.nativeOutput !== undefined)).toBe(
      false,
    );
    await expect(
      collect(fixture(events.slice(0, -1)).provider),
    ).rejects.toThrow();
  });

  it("does not accept native state from a stream without message_stop", async () => {
    const { provider } = fixture([
      start(),
      ...block(0, {
        type: "thinking",
        thinking: "private",
        signature: "signed",
      }),
      terminal()[0],
    ]);
    await expect(collect(provider)).rejects.toThrow();
  });
});

it("rejects a new Anthropic tool block after the finish reason", async () => {
  const { provider } = fixture([
    start(),
    ...block(0, { type: "text", text: "done" }),
    terminal("end_turn")[0],
    ...block(1, { type: "tool_use", id: "late", name: "late_tool", input: {} }),
    { type: "message_stop" },
  ]);
  await expect(collect(provider)).rejects.toThrow(/after.*finish/i);
});
