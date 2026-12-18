import { resolveReviewRequestSettings } from "../client/review-settings.js";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { ChatCompletionChunk } from "openai/resources/chat/completions/completions";
import { describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleProvider } from "./openai-compatible.js";
import type { InterfaceProviderStreamEvent, ModelMessage } from "./types.js";

function createChunk(
  chunk: Omit<ChatCompletionChunk, "id" | "created" | "model" | "object">,
): ChatCompletionChunk {
  return {
    id: "chatcmpl-test",
    created: 0,
    model: "gpt-4",
    object: "chat.completion.chunk",
    ...chunk,
  };
}

function createChunkStream(
  chunks: readonly ChatCompletionChunk[],
): AsyncGenerator<ChatCompletionChunk, void, unknown> {
  return (async function* (): AsyncGenerator<
    ChatCompletionChunk,
    void,
    unknown
  > {
    for (const chunk of chunks) {
      yield await Promise.resolve(chunk);
    }
  })();
}

function writeSse(response: ServerResponse, payload: unknown): void {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function drainRequest(request: IncomingMessage): Promise<void> {
  for await (const _ of request) {
    // Drain the request body before returning the fake streaming response.
  }
}

describe("openai-compatible provider", () => {
  it.each([
    [
      "https://dashscope.aliyuncs.com/compatible-mode/v1",
      "data:audio/wav;base64,AAAA",
    ],
    ["http://localhost:1/v1", "AAAA"],
  ])(
    "keeps media paired after all tool results on %s",
    async (baseUrl, encodedAudio) => {
      const provider = createOpenAICompatibleProvider({
        id: "test",
        apiKey: "test",
        baseUrl,
      });
      const create = vi
        .spyOn(provider.client.chat.completions, "create")
        .mockResolvedValue(createChunkStream([]) as never);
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
        input_audio: { format: "wav", data: "AAAA" },
      } as const;
      const history: ModelMessage[] = [
        { role: "user", content: [video, audio] },
        {
          role: "tool",
          callId: "left",
          content: [{ type: "text", text: "left.png" }, image],
        },
        { role: "tool", callId: "right", content: [video, audio] },
      ];
      const encoded = {
        ...audio,
        input_audio: { format: "wav", data: encodedAudio },
      };
      await provider.streamResponse({
        model: "test",
        messages: history,
        maxTokens: 32,
        promptCache: { strategy: "observe-only", reason: "test" },
      });
      expect(create.mock.calls[0]?.[0].messages).toEqual([
        { role: "user", content: [video, encoded] },
        {
          role: "tool",
          tool_call_id: "left",
          content: [{ type: "text", text: "left.png" }],
        },
        { role: "tool", tool_call_id: "right", content: "(no tool output)" },
        {
          role: "user",
          content: [
            { type: "text", text: "Media returned by tool call left:" },
            image,
            { type: "text", text: "Media returned by tool call right:" },
            video,
            encoded,
          ],
        },
      ]);
    },
  );

  it.each(["openai", "proxy"])(
    "serializes the %s review limit and lowered effort",
    async (id) => {
      const baseUrl = "https://api.openai.com/v1";
      const provider = createOpenAICompatibleProvider({
        id,
        baseUrl,
        apiKey: "fixture",
      });
      const create = vi
        .spyOn(provider.client.chat.completions, "create")
        .mockResolvedValue(createChunkStream([]) as never);
      const settings = resolveReviewRequestSettings({
        provider,
        config: {
          baseUrl,
          provider: id,
          model: "gpt-5.2",
          interfaceProvider: "openai-compatible",
          maxTokens: 8192,
          reasoning: { effort: "high" },
        },
      });
      await provider.streamResponse({
        ...settings,
        purpose: "auto-review",
        messages: [{ role: "user", content: "review" }],
        promptCache: { strategy: "observe-only", reason: "test" },
      });
      const body = create.mock.calls[0][0];
      expect(body).toMatchObject({
        reasoning_effort: "medium",
        [id === "openai" ? "max_completion_tokens" : "max_tokens"]: 4096,
      });
      expect(body).not.toHaveProperty(
        id === "openai" ? "max_tokens" : "max_completion_tokens",
      );
    },
  );

  it.each([
    ["openai", "gpt-4.1", "agent-step", 8192, "max_completion_tokens"],
    ["openai", "o3", "context-summary", 32768, "max_completion_tokens"],
    ["deepseek", "deepseek-flash", "agent-step", 8192, "max_tokens"],
    ["deepseek", "deepseek-flash", "context-summary", 16384, "max_tokens"],
  ] as const)(
    "sends the %s %s %s output budget through %s tokens using %s",
    async (id, model, purpose, maxTokens, field) => {
      const provider = createOpenAICompatibleProvider({
        id,
        apiKey: "test-key",
        baseUrl: "http://localhost:1",
      });
      const create = vi
        .spyOn(provider.client.chat.completions, "create")
        .mockResolvedValue(createChunkStream([]) as never);
      await provider.streamResponse({
        model,
        messages: [{ role: "user", content: "Reply OK." }],
        maxTokens,
        purpose,
        promptCache: { strategy: "observe-only", reason: "test" },
      });
      const body = create.mock.calls[0][0];
      expect(body[field]).toBe(maxTokens);
      expect(
        body[field === "max_tokens" ? "max_completion_tokens" : "max_tokens"],
      ).toBeUndefined();
    },
  );

  it("preserves role-specific empty, absent, null and multimodal input without normalizing values", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "test",
      apiKey: "test-key",
      baseUrl: "http://localhost:1",
    });
    const create = vi
      .spyOn(provider.client.chat.completions, "create")
      .mockResolvedValue(createChunkStream([]) as never);
    const messages: ModelMessage[] = [
      { role: "system", content: "", name: "policy" },
      {
        role: "developer",
        content: [{ type: "text", text: "" }],
        name: "developer",
      },
      { role: "user", content: [], name: "reader" },
      {
        role: "assistant",
        content: [],
        name: "writer",
        audio: null,
        refusal: "no",
      },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: null,
        toolCalls: [{ callId: "c1", name: "read", argumentsJson: "{}" }],
      },
      {
        role: "assistant",
        toolCalls: [{ callId: "c2", name: "read", argumentsJson: "{ }" }],
      },
      { role: "tool", callId: "c1", content: [] },
      {
        role: "tool",
        callId: "c2",
        content: [
          {
            type: "text",
            text: "",
            cacheControl: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: {
              url: "https://example.test/image.png",
              detail: "high",
            },
            prompt_cache_breakpoint: { mode: "explicit" },
          },
          { type: "input_audio", input_audio: { data: "AA==", format: "mp3" } },
          {
            type: "file",
            file: {
              file_data: "data:text/plain;base64,AA==",
              file_id: "file-1",
              filename: "a.txt",
            },
          },
        ],
      },
    ];
    const before = structuredClone(messages);
    await provider.streamResponse({
      model: "test",
      messages,
      tools: [],
      temperature: 0,
      maxTokens: 32,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    expect(create.mock.calls[0]?.[0].messages).toEqual([
      { role: "system", content: "", name: "policy" },
      {
        role: "developer",
        content: [{ type: "text", text: "" }],
        name: "developer",
      },
      { role: "user", content: [], name: "reader" },
      {
        role: "assistant",
        content: [],
        name: "writer",
        audio: null,
        refusal: "no",
      },
      { role: "assistant", content: "" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "read", arguments: "{}" },
          },
        ],
      },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "c2",
            type: "function",
            function: { name: "read", arguments: "{ }" },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: [] },
      {
        role: "tool",
        tool_call_id: "c2",
        content: [
          {
            type: "text",
            text: "",
            cache_control: { type: "ephemeral", ttl: "1h" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: {
              url: "https://example.test/image.png",
              detail: "high",
            },
            prompt_cache_breakpoint: { mode: "explicit" },
          },
          { type: "input_audio", input_audio: { data: "AA==", format: "mp3" } },
          {
            type: "file",
            file: {
              file_data: "data:text/plain;base64,AA==",
              file_id: "file-1",
              filename: "a.txt",
            },
          },
        ],
      },
    ]);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("tools");
    expect(messages).toEqual(before);
  });

  it("should build streaming request parameters for OpenAI-compatible APIs", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
    });
    const create = vi
      .spyOn(provider.client.chat.completions, "create")
      .mockResolvedValue(
        createChunkStream([
          createChunk({
            choices: [
              {
                delta: { content: "ok" },
                finish_reason: "stop",
                index: 0,
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          }),
        ]) as unknown as Awaited<
          ReturnType<typeof provider.client.chat.completions.create>
        >,
      );

    const controller = new AbortController();
    const tools = [
      {
        name: "test_tool",
        description: "Test tool",
        inputSchema: {
          type: "object" as const,
          properties: {},
        },
      },
    ];
    const stream = await provider.streamResponse({
      model: "gpt-4",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0.7,
      maxTokens: 128,
      promptCache: { strategy: "observe-only", reason: "test" },
      tools,
      signal: controller.signal,
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of stream) {
      events.push(event);
    }

    expect(create).toHaveBeenCalledWith(
      {
        model: "gpt-4",
        messages: [{ role: "user", content: "Hello" }],
        temperature: 0.7,
        max_completion_tokens: 128,
        stream: true,
        stream_options: { include_usage: true },
        tools: [
          {
            type: "function",
            function: {
              name: "test_tool",
              description: "Test tool",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      },
      { signal: controller.signal },
    );
    expect(events).toEqual([
      {
        textDelta: "ok",
        finishReason: "stop",
        rawFinishReason: "stop",
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
        },
      },
    ]);
  });

  it("should normalize tool call deltas and legacy finish reasons", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "zhipu",
      apiKey: "test-key",
      baseUrl: "https://example.com/v1",
    });
    const invalidIndices = [
      {},
      { index: null },
      { index: "0" },
      { index: -1 },
      { index: 0.5 },
      { index: Number.MAX_SAFE_INTEGER + 1 },
    ];
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      createChunkStream([
        createChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_123",
                    function: {
                      name: "get_weather",
                      arguments: '{"location":"',
                    },
                  },
                ],
              },
              finish_reason: null,
              index: 0,
            },
          ],
        }),
        createChunk({
          choices: [
            {
              delta: {
                tool_calls: invalidIndices.map((fields) => ({
                  ...fields,
                  function: { arguments: "" },
                })),
              } as unknown as ChatCompletionChunk.Choice["delta"],
              finish_reason: null,
              index: 0,
            },
          ],
        }),
        createChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: {
                      arguments: 'NYC"}',
                    },
                  },
                ],
              },
              finish_reason: "function_call",
              index: 0,
            },
          ],
        }),
      ]) as unknown as Awaited<
        ReturnType<typeof provider.client.chat.completions.create>
      >,
    );

    const stream = await provider.streamResponse({
      model: "glm-4-plus",
      messages: [{ role: "user", content: "weather" }],
      temperature: 0.2,
      maxTokens: 64,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        toolCallDeltas: [
          {
            index: 0,
            id: "call_123",
            name: "get_weather",
            argumentsDelta: '{"location":"',
          },
        ],
      },
      { toolCallDeltas: invalidIndices.map(() => ({ argumentsDelta: "" })) },
      {
        toolCallDeltas: [
          {
            index: 0,
            argumentsDelta: 'NYC"}',
          },
        ],
        finishReason: "tool_calls",
        rawFinishReason: "function_call",
      },
    ]);
  });

  it("should keep OpenAI-compatible reasoning deltas separate from content deltas", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "zhipu",
      apiKey: "test-key",
      baseUrl: "https://example.com/v1",
    });
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      createChunkStream([
        createChunk({
          choices: [
            {
              delta: {
                content: "",
                reasoning_content: "hidden reasoning",
              } as unknown as ChatCompletionChunk.Choice["delta"],
              finish_reason: null,
              index: 0,
            },
          ],
        }),
        createChunk({
          choices: [
            {
              delta: { content: "pong" },
              finish_reason: null,
              index: 0,
            },
          ],
        }),
        createChunk({
          choices: [
            {
              delta: {},
              finish_reason: "stop",
              index: 0,
            },
          ],
        }),
      ]) as unknown as Awaited<
        ReturnType<typeof provider.client.chat.completions.create>
      >,
    );

    const stream = await provider.streamResponse({
      model: "glm-4.7",
      messages: [{ role: "user", content: "Reply with exactly: pong" }],
      temperature: 0,
      maxTokens: 16,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      { reasoningTextDelta: "hidden reasoning" },
      { textDelta: "pong" },
      {
        finishReason: "stop",
        rawFinishReason: "stop",
        nativeOutput: {
          protocol: "openai-compatible",
          reasoningField: "reasoning_content",
          reasoningText: "hidden reasoning",
        },
      },
    ]);
  });

  it("should yield token usage from the final usage-only chunk", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
    });
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      createChunkStream([
        createChunk({
          choices: [
            {
              delta: { content: "ok" },
              finish_reason: "stop",
              index: 0,
            },
          ],
        }),
        createChunk({
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
          },
        }),
      ]) as unknown as Awaited<
        ReturnType<typeof provider.client.chat.completions.create>
      >,
    );

    const stream = await provider.streamResponse({
      model: "gpt-4",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0.7,
      maxTokens: 128,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];

    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        textDelta: "ok",
        finishReason: "stop",
        rawFinishReason: "stop",
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
        },
      },
    ]);
  });

  it("prefers final usage-only accounting over preliminary finish-chunk usage", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
    });
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      createChunkStream([
        createChunk({
          choices: [
            {
              delta: { content: "ok" },
              finish_reason: "stop",
              index: 0,
            },
          ],
          usage: {
            prompt_tokens: 5,
            completion_tokens: 1,
            total_tokens: 6,
          },
        }),
        createChunk({
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: 12,
          },
        }),
      ]) as unknown as Awaited<
        ReturnType<typeof provider.client.chat.completions.create>
      >,
    );

    const stream = await provider.streamResponse({
      model: "gpt-4",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
      maxTokens: 16,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([
      {
        finishReason: "stop",
        rawFinishReason: "stop",
        textDelta: "ok",
        tokenUsage: {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 12,
        },
      },
    ]);
  });

  it("preserves an unknown raw finish reason instead of dropping the event", async () => {
    const provider = createOpenAICompatibleProvider({
      id: "openai",
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1",
    });
    vi.spyOn(provider.client.chat.completions, "create").mockResolvedValue(
      createChunkStream([
        createChunk({
          choices: [
            {
              delta: {},
              finish_reason: "future_reason" as never,
              index: 0,
            },
          ],
        }),
      ]) as unknown as Awaited<
        ReturnType<typeof provider.client.chat.completions.create>
      >,
    );

    const stream = await provider.streamResponse({
      model: "gpt-4",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0,
      maxTokens: 16,
      promptCache: { strategy: "observe-only", reason: "test" },
    });
    const events: InterfaceProviderStreamEvent[] = [];
    for await (const event of stream) {
      events.push(event);
    }

    expect(events).toEqual([{ rawFinishReason: "future_reason" }]);
  });

  it("should stream chunked local SSE responses with native fetch on Node", async () => {
    const server = createServer((request, response) => {
      void drainRequest(request)
        .then(() => {
          response.writeHead(200, {
            "cache-control": "no-cache",
            "content-type": "text/event-stream; charset=utf-8",
          });
          writeSse(response, {
            choices: [
              {
                delta: { content: "chunked ok" },
                finish_reason: null,
                index: 0,
              },
            ],
            created: 0,
            id: "chatcmpl-test",
            model: "fake-model",
            object: "chat.completion.chunk",
          });
          writeSse(response, {
            choices: [
              {
                delta: {},
                finish_reason: "stop",
                index: 0,
              },
            ],
            created: 0,
            id: "chatcmpl-test",
            model: "fake-model",
            object: "chat.completion.chunk",
          });
          writeSse(response, {
            choices: [],
            created: 0,
            id: "chatcmpl-test",
            model: "fake-model",
            object: "chat.completion.chunk",
            usage: {
              completion_tokens: 2,
              prompt_tokens: 1,
              total_tokens: 3,
            },
          });
          response.end("data: [DONE]\n\n");
        })
        .catch((error: unknown) => {
          response.destroy(error instanceof Error ? error : undefined);
        });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    try {
      const address = server.address() as AddressInfo;
      const provider = createOpenAICompatibleProvider({
        id: "openai",
        apiKey: "test-key",
        baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
      });
      const stream = await provider.streamResponse({
        model: "fake-model",
        messages: [{ role: "user", content: "Hello" }],
        temperature: 0,
        maxTokens: 128,
        promptCache: { strategy: "observe-only", reason: "test" },
      });
      const events: InterfaceProviderStreamEvent[] = [];

      for await (const event of stream) {
        events.push(event);
      }

      expect(events).toEqual([
        { textDelta: "chunked ok" },
        {
          finishReason: "stop",
          rawFinishReason: "stop",
          tokenUsage: {
            inputTokens: 1,
            outputTokens: 2,
            totalTokens: 3,
          },
        },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  });
});
