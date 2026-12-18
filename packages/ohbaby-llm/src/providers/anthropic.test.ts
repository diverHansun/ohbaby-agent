import { resolveReviewRequestSettings } from "../client/review-settings.js";
import { streamResponse } from "../client/streaming.js";
import { resolvePromptCacheRequest } from "../client/prompt-cache.js";
import { APIUserAbortError } from "@anthropic-ai/sdk/error";
import { Stream } from "@anthropic-ai/sdk/core/streaming";
import type {
  MessageCreateParams,
  RawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/messages";
import { describe, expect, it, vi } from "vitest";
import { createAnthropicProvider } from "./anthropic.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  ModelMessage,
} from "./types.js";

function createRawStream(
  events: readonly RawMessageStreamEvent[],
): Stream<RawMessageStreamEvent> {
  return new Stream(async function* () {
    for (const event of events) {
      yield await Promise.resolve(event);
    }
  }, new AbortController());
}

const messageStart: RawMessageStreamEvent = {
  type: "message_start",
  message: {
    id: "msg_fixture",
    type: "message",
    role: "assistant",
    content: [],
    model: "test",
    container: null,
    stop_reason: null,
    stop_details: null,
    stop_sequence: null,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: null,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
    },
  },
};

function customToolNames(tools: MessageCreateParams["tools"]): string[] {
  return (tools ?? []).map((tool) => {
    if (!("name" in tool) || !("input_schema" in tool)) {
      throw new Error("Expected an Anthropic custom tool.");
    }
    return tool.name;
  });
}

describe("anthropic provider", () => {
  it.each([
    {
      description: "a missing message_start",
      events: [{ type: "message_stop" }],
    },
    {
      description: "a duplicate message_start",
      events: [messageStart, messageStart],
    },
  ] as const)(
    "rejects $description in a summary stream",
    async ({ events }) => {
      const provider = createAnthropicProvider({
        id: "test",
        apiKey: "test-key",
        baseUrl: "http://localhost:1",
      });
      vi.spyOn(provider.client.messages, "create").mockResolvedValue(
        createRawStream(events),
      );
      const result = await provider.streamResponse({
        model: "test",
        messages: [{ role: "user", content: "Summarize" }],
        maxTokens: 32,
        purpose: "context-summary",
        promptCache: { strategy: "observe-only", reason: "test" },
      });
      await expect(result[Symbol.asyncIterator]().next()).rejects.toThrow(
        "Unexpected Anthropic message event order.",
      );
    },
  );

  it.each(["caller", "provider"] as const)(
    "recognizes a %s abort when the SDK stream ends",
    async (source) => {
      const provider = createAnthropicProvider({
        id: "test",
        apiKey: "test-key",
        baseUrl: "http://localhost:1",
      });
      const caller = new AbortController();
      const raw = createRawStream([messageStart]);
      vi.spyOn(provider.client.messages, "create").mockResolvedValue(raw);
      const result = await provider.streamResponse({
        model: "test",
        messages: [{ role: "user", content: "Summarize" }],
        maxTokens: 32,
        purpose: "context-summary",
        promptCache: { strategy: "observe-only", reason: "test" },
        signal: caller.signal,
      });
      (source === "caller" ? caller : raw.controller).abort();
      await expect(
        result[Symbol.asyncIterator]().next(),
      ).rejects.toBeInstanceOf(APIUserAbortError);
    },
  );

  it("retains existing text filtering, system order and ignored rare fields", async () => {
    const provider = createAnthropicProvider({
      id: "test",
      apiKey: "test-key",
      baseUrl: "http://localhost:1",
    });
    const stream = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(createRawStream([]));
    const messages: ModelMessage[] = [
      {
        role: "system",
        name: "not-sent",
        content: [
          {
            type: "text",
            text: "first",
            cacheControl: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
      { role: "developer", content: "second" },
      {
        role: "user",
        name: "not-sent",
        content: [
          {
            type: "image_url",
            image_url: { url: "https://example.test/a.png" },
          },
          {
            type: "text",
            text: "keep",
            prompt_cache_breakpoint: { mode: "explicit" },
          },
          { type: "input_audio", input_audio: { data: "AA==", format: "wav" } },
          { type: "file", file: {} },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "" },
          { type: "refusal", refusal: "not-sent" },
          { type: "text", text: "two" },
        ],
        name: "not-sent",
        audio: { id: "not-sent" },
        refusal: "not-sent",
        reasoningText: "not-sent",
      },
      { role: "user", content: "" },
      { role: "assistant", content: null },
    ];
    const before = structuredClone(messages);
    await provider.streamResponse({
      model: "test",
      messages,
      temperature: 0,
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    expect(stream.mock.calls[0]?.[0]).toEqual({
      model: "test",
      system: "first\n\nsecond",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "url", url: "https://example.test/a.png" },
            },
            { type: "text", text: "keep" },
            {
              type: "audio",
              source: { type: "base64", media_type: "audio/wav", data: "AA==" },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "one" },
            { type: "text", text: "two" },
          ],
        },
        { role: "user", content: "" },
        { role: "assistant", content: "" },
      ],
      max_tokens: 32,
      stream: true,
      temperature: 0,
    });
    expect(messages).toEqual(before);
  });

  it("puts tool images inside the originating result and extended media after all tool_result blocks", async () => {
    const provider = createAnthropicProvider({
      id: "test",
      apiKey: "test",
      baseUrl: "http://localhost:1",
    });
    const create = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(createRawStream([]));
    const image = {
      type: "image_url",
      image_url: { url: "data:image/png;base64,AQ==" },
    } as const;
    const video = {
      type: "video_url",
      video_url: { url: "data:video/mp4;base64,Ag==" },
    } as const;
    const audio = {
      type: "input_audio",
      input_audio: { format: "wav", data: "Aw==" },
    } as const;
    await provider.streamResponse({
      model: "test",
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
      messages: [
        { role: "user", content: [image, audio, video] },
        { role: "tool", callId: "one", content: [image, audio] },
        { role: "tool", callId: "two", content: [video] },
      ],
    });
    const imageBlock = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AQ==" },
    };
    const audioBlock = {
      type: "audio",
      source: { type: "base64", media_type: "audio/wav", data: "Aw==" },
    };
    const videoBlock = {
      type: "video",
      source: { type: "base64", media_type: "video/mp4", data: "Ag==" },
    };
    const one = { type: "text", text: "Media returned by tool call one:" };
    const two = { type: "text", text: "Media returned by tool call two:" };
    expect(create.mock.calls[0]?.[0].messages).toEqual([
      { role: "user", content: [imageBlock, audioBlock, videoBlock] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "one",
            content: [one, imageBlock],
          },
          {
            type: "tool_result",
            tool_use_id: "two",
            content: "(no tool output)",
          },
          one,
          audioBlock,
          two,
          videoBlock,
        ],
      },
    ]);
  });

  it.each<ModelMessage>([
    { role: "system", content: [] },
    { role: "developer", content: [] },
    { role: "user", content: [] },
    { role: "assistant", content: [] },
    {
      role: "user",
      content: [{ type: "file", file: {} }],
    },
    { role: "assistant", content: [{ type: "refusal", refusal: "no" }] },
  ])("still rejects non-tool arrays without a text block: %j", (message) => {
    const provider = createAnthropicProvider({
      id: "test",
      apiKey: "test-key",
      baseUrl: "http://localhost:1",
    });
    const stream = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(createRawStream([]));
    expect(() =>
      provider.streamResponse({
        model: "test",
        messages: [message],
        temperature: 0,
        maxTokens: 32,
        promptCache: { strategy: "observe-only", reason: "test" },
      }),
    ).toThrow(/Unsupported .* content/u);
    expect(stream).not.toHaveBeenCalled();
  });

  it("replays invalid historical arguments as empty objects", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    const create = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(createRawStream([]));
    const toolCalls = ["{bad", "", "null", "[1,2]", '"str"'].map(
      (argumentsJson, index) => ({
        callId: `call_${String(index)}`,
        name: "lookup",
        argumentsJson,
      }),
    );
    await provider.streamResponse({
      model: "claude",
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
      messages: [{ role: "assistant", content: null, toolCalls }],
    });
    expect(create.mock.calls[0][0].messages).toEqual([
      {
        role: "assistant",
        content: toolCalls.map((call) => ({
          type: "tool_use",
          id: call.callId,
          name: call.name,
          input: {},
        })),
      },
    ]);
  });

  it("keeps the cached system block separate when a summary replaces an empty user prefix", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    const create = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(createRawStream([]));
    const request: InterfaceProviderRequest = {
      model: "claude",
      maxTokens: 32,
      promptCache: {
        strategy: "anthropic-explicit-last-block",
        messageBoundary: 1,
        reason: "test",
      },
      messages: [
        { role: "system", content: "cached" },
        { role: "user", content: "" },
        { role: "system", content: "tail" },
        { role: "user", content: "Summarize" },
      ],
    };
    await provider.streamResponse(request);
    expect(create.mock.calls[0][0]).toMatchObject({
      messages: [{ role: "user", content: "Summarize" }],
      system: [
        { type: "text", text: "cached", cache_control: { type: "ephemeral" } },
        { type: "text", text: "tail" },
      ],
    });
    expect(() =>
      provider.streamResponse({
        ...request,
        messages: [
          ...request.messages.slice(0, 2),
          { role: "tool", callId: "orphan", content: "" },
        ],
      }),
    ).toThrow(/boundary cannot split a tool roundtrip/u);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    { high: 4096, medium: 2048, effort: "medium" },
    { high: 2048, medium: 4096, effort: "high" },
  ])("caps review thinking at $high", async ({ high, medium, effort }) => {
    const baseUrl = "https://api.anthropic.com";
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "fixture",
      baseUrl,
    });
    const create = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(
        createRawStream([
          messageStart,
          {
            type: "message_delta",
            delta: {
              container: null,
              stop_reason: "end_turn",
              stop_details: null,
              stop_sequence: null,
            },
            usage: {
              input_tokens: 12,
              output_tokens: 4,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          { type: "message_stop" },
        ]),
      );
    const client = {
      provider,
      config: {
        provider: "anthropic",
        baseUrl,
        model: "budget",
        interfaceProvider: "anthropic" as const,
        maxTokens: 8192,
        reasoning: { effort: "high" },
        modelProfiles: [
          {
            model: "budget",
            contextWindowTokens: 128000,
            reasoningCapabilities: {
              mode: "effort" as const,
              wire: "anthropic-budget" as const,
              supportsDisabled: true,
              efforts: ["medium", "high"],
              budgets: { medium, high },
            },
          },
        ],
      },
    };
    const preparedSettings = resolveReviewRequestSettings(client);
    expect(preparedSettings.reasoning?.effort).toBe(effort);
    const frames = streamResponse(
      client,
      [{ role: "user", content: "review" }],
      { purpose: "auto-review", preparedSettings },
    );
    for await (const frame of frames) {
      if (frame.isComplete) expect(frame.finishReason).toBe("stop");
    }
    expect(create.mock.calls[0][0]).toMatchObject({
      max_tokens: 4096,
      thinking: { type: "enabled", budget_tokens: 2048 },
    });
  });

  it.each(["https://api.anthropic.com", "https://zenmux.ai/api/anthropic/v1"])(
    "moves the cache marker to each new review action on %s",
    async (baseUrl) => {
      const provider = createAnthropicProvider({
        id: "anthropic",
        apiKey: "fixture",
        baseUrl,
      });
      const create = vi
        .spyOn(provider.client.messages, "create")
        .mockResolvedValue(createRawStream([]));
      const config = {
        provider: "anthropic",
        baseUrl,
        interfaceProvider: "anthropic" as const,
        model: "claude-sonnet-4-6",
        maxTokens: 8192,
        reasoning: { effort: "high" },
      };
      const settings = resolveReviewRequestSettings({ provider, config });
      const task = '{"userTask":"test"}';
      const a1 = '{"tool":"bash","args":{"command":"one"}}';
      const result = '{"status":"completed"}';
      const a2 = '{"tool":"bash","args":{"command":"two"}}';
      const pending = '{"pendingReview":true}';
      for (const history of [
        [task, a1],
        [task, a1, result, a2],
      ]) {
        const messages: ModelMessage[] = [
          { role: "system", content: "policy" },
          ...[...history, pending].map((content) => ({
            role: "user" as const,
            content,
          })),
        ];
        const promptCache = resolvePromptCacheRequest({
          ...config,
          policy: "auto",
          purpose: "auto-review",
          sessionId: "session",
          messages,
        });
        await provider.streamResponse({
          ...settings,
          purpose: "auto-review",
          messages,
          promptCache,
        });
      }
      const [first, next] = create.mock.calls.map(([body]) => body);
      if (baseUrl === "https://api.anthropic.com")
        expect(first).toMatchObject({
          max_tokens: 4096,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
        });
      const block = (text: string, cached = false): object => ({
        type: "text",
        text,
        ...(cached ? { cache_control: { type: "ephemeral" } } : {}),
      });
      expect(first.messages).toEqual([
        {
          role: "user",
          content: [block(task), block(a1, true), block(pending)],
        },
      ]);
      expect(next.messages).toEqual([
        {
          role: "user",
          content: [
            block(task),
            block(a1),
            block(result),
            block(a2, true),
            block(pending),
          ],
        },
      ]);
    },
  );

  it("should convert model messages and tools to Anthropic params", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    const stream = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(
        createRawStream([
          messageStart,
          {
            type: "message_delta",
            delta: {
              container: null,
              stop_reason: "end_turn",
              stop_details: null,
              stop_sequence: null,
            },
            usage: {
              input_tokens: 12,
              output_tokens: 4,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          { type: "message_stop" },
        ]),
      );

    const controller = new AbortController();
    const events: InterfaceProviderStreamEvent[] = [];
    const request: InterfaceProviderRequest = {
      model: "claude-3-5-sonnet-latest",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "What is the weather?" },
        {
          role: "assistant",
          content: "Let me check.",
          toolCalls: [
            {
              callId: "call_1",
              name: "get_weather",
              argumentsJson: '{"location":"NYC"}',
            },
          ],
        },
        {
          role: "tool",
          callId: "call_1",
          content: "Sunny",
        },
      ],
      temperature: 0.7,
      maxTokens: 512,
      promptCache: { strategy: "observe-only" as const, reason: "test" },
      tools: [
        {
          name: "get_weather",
          description: "Fetch weather by location",
          inputSchema: {
            type: "object",
            properties: {
              location: { type: "string" },
            },
            required: ["location"],
          },
        },
      ],
      signal: controller.signal,
    };
    const result = await provider.streamResponse(request);

    for await (const event of result) {
      events.push(event);
    }

    expect(stream).toHaveBeenCalledWith(
      {
        model: "claude-3-5-sonnet-latest",
        system: "You are helpful.",
        messages: [
          {
            role: "user",
            content: "What is the weather?",
          },
          {
            role: "assistant",
            content: [
              { type: "text", text: "Let me check." },
              {
                type: "tool_use",
                id: "call_1",
                name: "get_weather",
                input: { location: "NYC" },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_1",
                content: "Sunny",
              },
            ],
          },
        ],
        max_tokens: 512,
        stream: true,
        temperature: 0.7,
        tools: [
          {
            name: "get_weather",
            description: "Fetch weather by location",
            input_schema: {
              type: "object",
              properties: {
                location: { type: "string" },
              },
              required: ["location"],
            },
          },
        ],
      },
      { signal: controller.signal },
    );
    expect(events).toEqual([
      {
        finishReason: "stop",
        rawFinishReason: "end_turn",
        tokenUsage: {
          inputTokens: 12,
          outputTokens: 4,
          totalTokens: 16,
        },
      },
    ]);
  });

  it("should normalize Anthropic text and tool-use streaming events", async () => {
    const provider = createAnthropicProvider({
      id: "claude",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    vi.spyOn(provider.client.messages, "create").mockResolvedValue(
      createRawStream([
        messageStart,
        {
          type: "content_block_start",
          index: 0,
          content_block: {
            citations: null,
            type: "text",
            text: "",
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "text_delta",
            text: "Hello",
          },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: {
            caller: { type: "direct" },
            type: "tool_use",
            id: "toolu_1",
            name: "get_weather",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: '{"location":"',
          },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: 'NYC"}',
          },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "message_delta",
          delta: {
            container: null,
            stop_reason: "tool_use",
            stop_details: null,
            stop_sequence: null,
          },
          usage: {
            input_tokens: 20,
            output_tokens: 8,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens_details: null,
            server_tool_use: null,
          },
        },
        { type: "message_stop" },
      ]),
    );

    const result = await provider.streamResponse({
      model: "claude-3-5-haiku-latest",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0.2,
      maxTokens: 128,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of result) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        textDelta: "Hello",
      },
      {
        toolCallDeltas: [
          {
            index: 1,
            id: "toolu_1",
            name: "get_weather",
          },
        ],
      },
      {
        toolCallDeltas: [
          {
            index: 1,
            argumentsDelta: '{"location":"',
          },
        ],
      },
      {
        toolCallDeltas: [
          {
            index: 1,
            argumentsDelta: 'NYC"}',
          },
        ],
      },
      {
        finishReason: "tool_calls",
        rawFinishReason: "tool_use",
        tokenUsage: {
          inputTokens: 20,
          outputTokens: 8,
          totalTokens: 28,
        },
      },
      {
        nativeOutput: {
          protocol: "anthropic",
          items: [
            { type: "text", text: "Hello" },
            {
              type: "tool_use",
              id: "toolu_1",
              name: "get_weather",
              input: { location: "NYC" },
            },
          ],
        },
      },
    ]);
  });

  it("should preserve pause_turn as raw finish reason", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    vi.spyOn(provider.client.messages, "create").mockResolvedValue(
      createRawStream([
        messageStart,
        {
          type: "message_delta",
          delta: {
            container: null,
            stop_reason: "pause_turn",
            stop_details: null,
            stop_sequence: null,
          },
          usage: {
            input_tokens: 5,
            output_tokens: 1,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            output_tokens_details: null,
            server_tool_use: null,
          },
        },
        { type: "message_stop" },
      ]),
    );

    const result = await provider.streamResponse({
      model: "claude-3-5-sonnet-latest",
      messages: [{ role: "user", content: "pause" }],
      temperature: 0.2,
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of result) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        finishReason: "stop",
        rawFinishReason: "pause_turn",
        tokenUsage: {
          inputTokens: 5,
          outputTokens: 1,
          totalTokens: 6,
        },
      },
    ]);
  });

  it("merges message_start cache usage with cumulative message_delta usage", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    vi.spyOn(provider.client.messages, "create").mockResolvedValue(
      createRawStream([
        {
          type: "message_start",
          message: {
            usage: {
              cache_creation_input_tokens: 400,
              cache_read_input_tokens: 600,
              input_tokens: 100,
              output_tokens: 0,
            },
          },
        } as unknown as RawMessageStreamEvent,
        {
          type: "message_delta",
          delta: {
            container: null,
            stop_reason: "end_turn",
            stop_details: null,
            stop_sequence: null,
          },
          usage: {
            input_tokens: 0,
            output_tokens: 25,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens_details: null,
            server_tool_use: null,
          },
        },
        { type: "message_stop" },
      ]),
    );

    const stream = await provider.streamResponse({
      model: "claude-3-5-sonnet-latest",
      messages: [{ role: "user", content: "cached" }],
      temperature: 0,
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        finishReason: "stop",
        rawFinishReason: "end_turn",
        tokenUsage: {
          inputBreakdown: {
            cacheRead: 600,
            cacheWrite: 400,
            observed: { cacheRead: true, cacheWrite: true },
            uncached: 100,
          },
          inputTokens: 1_100,
          outputTokens: 25,
          totalTokens: 1_125,
        },
      },
    ]);
  });

  it("converts newly resolved tool sets on successive requests", async () => {
    const provider = createAnthropicProvider({
      id: "anthropic",
      apiKey: "test-key",
      baseUrl: "https://api.anthropic.com",
    });
    const stream = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue(
        createRawStream([
          messageStart,
          {
            type: "message_delta",
            delta: {
              container: null,
              stop_reason: "end_turn",
              stop_details: null,
              stop_sequence: null,
            },
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: null,
              cache_read_input_tokens: null,
              output_tokens_details: null,
              server_tool_use: null,
            },
          },
          { type: "message_stop" },
        ]),
      );
    const selectTools = {
      name: "select_tools",
      description: "Load an MCP tool.",
      inputSchema: { type: "object", properties: {} },
    };
    const selectedMcpTool = {
      name: "mcp_s7_example_t6_search",
      description: "MCP tool loaded on demand.",
      inputSchema: { type: "object", properties: {} },
    };
    const baseRequest = {
      maxTokens: 32,
      promptCache: { strategy: "observe-only" as const, reason: "test" },
      messages: [{ role: "user" as const, content: "Continue" }],
      model: "claude-3-5-haiku-latest",
      temperature: 0,
    };

    for (const tools of [[selectTools], [selectTools, selectedMcpTool]]) {
      const result = await provider.streamResponse({
        ...baseRequest,
        tools,
      });
      for await (const _event of result) {
        // Exhaust the stream so each request completes before inspecting calls.
      }
    }

    expect(stream).toHaveBeenCalledTimes(2);
    expect(customToolNames(stream.mock.calls[0]?.[0].tools)).toEqual([
      "select_tools",
    ]);
    expect(customToolNames(stream.mock.calls[1]?.[0].tools)).toEqual([
      "select_tools",
      "mcp_s7_example_t6_search",
    ]);
  });
});
