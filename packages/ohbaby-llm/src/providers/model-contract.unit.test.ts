import { sanitizeWirePayload } from "./sanitize-unicode.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpenAICompatibleProvider } from "./openai-compatible.js";
import { createAnthropicProvider } from "./anthropic.js";
import { createOpenAIResponsesProvider } from "./openai-responses.js";
import type { InterfaceProviderRequest } from "./types.js";

const options = { id: "test", apiKey: "test", baseUrl: "http://localhost:1" };
const base = {
  model: "test",
  temperature: 0,
  maxTokens: 32,
  promptCache: { strategy: "observe-only" as const, reason: "test" },
};
afterEach(() => vi.restoreAllMocks());

describe("model request contract", () => {
  it("repairs lone surrogates in SDK request text and schema keys for all three protocols", async () => {
    const chat = createOpenAICompatibleProvider(options);
    const responses = createOpenAIResponsesProvider(options);
    const anthropic = createAnthropicProvider(options);
    const chatCreate = vi
      .spyOn(chat.client.chat.completions, "create")
      .mockResolvedValue({} as never);
    const responsesCreate = vi
      .spyOn(responses.client.responses, "create")
      .mockResolvedValue({} as never);
    const anthropicCreate = vi
      .spyOn(anthropic.client.messages, "create")
      .mockResolvedValue({} as never);
    const text = "中🚀\ud800";
    const constraints = {
      type: "object",
      oneOf: [{ required: ["path"] }, { required: ["id"] }],
      properties: {
        path: { type: "string" },
        id: { type: "string" },
        tags: { type: "array", items: { type: "string" }, uniqueItems: true },
      },
    };
    const schema = Object.freeze({
      type: "object",
      properties: Object.freeze({ ["key\udc00"]: { type: "string" } }),
    });
    const request: InterfaceProviderRequest = {
      ...base,
      messages: [
        { role: "system", content: text },
        { role: "user", content: text },
        {
          role: "assistant",
          content: text,
          toolCalls: [{ callId: "c", name: "read", argumentsJson: "{}" }],
        },
        { role: "tool", callId: "c", content: text },
      ],
      tools: [
        { name: "read", description: text, inputSchema: schema },
        { name: "empty", inputSchema: {} },
        { name: "lookup", inputSchema: constraints },
      ],
    };
    for (const provider of [chat, responses, anthropic])
      await provider.streamResponse(request);
    for (const body of [
      chatCreate.mock.calls[0][0],
      responsesCreate.mock.calls[0][0],
      anthropicCreate.mock.calls[0][0],
    ]) {
      const json = JSON.stringify(body);
      expect(json).toContain("key�");
      expect(json).toContain("中🚀�");
      expect(json).not.toMatch(/\\u(?:d800|dc00)/i);
    }
    expect(chatCreate.mock.calls[0][0].tools?.slice(1)).toMatchObject([
      { function: { parameters: { type: "object" } } },
      { function: { parameters: constraints } },
    ]);
    expect(responsesCreate.mock.calls[0][0].tools?.slice(1)).toMatchObject([
      { parameters: { type: "object" } },
      { parameters: constraints },
    ]);
    expect(anthropicCreate.mock.calls[0][0].tools?.slice(1)).toMatchObject([
      { input_schema: { type: "object" } },
      { input_schema: constraints },
    ]);
    expect(schema.properties).toHaveProperty("key\udc00");
  });

  it("projects historical tool names and arguments in each SDK request", async () => {
    const chat = createOpenAICompatibleProvider(options);
    const responses = createOpenAIResponsesProvider(options);
    const anthropic = createAnthropicProvider(options);
    const chatCreate = vi
      .spyOn(chat.client.chat.completions, "create")
      .mockResolvedValue({} as never);
    const responsesCreate = vi
      .spyOn(responses.client.responses, "create")
      .mockResolvedValue({} as never);
    const anthropicCreate = vi
      .spyOn(anthropic.client.messages, "create")
      .mockResolvedValue({} as never);
    const old = "mcp_s6_server_t70_" + "x".repeat(70);
    const inconsistent = old.replace("_t70_", "_t69_");
    const names = [
      "known.tool",
      " ",
      "",
      "bad@name",
      "x".repeat(65),
      old,
      inconsistent,
    ];
    const expected = [
      "known.tool",
      "_invalid_tool_name",
      "_invalid_tool_name",
      "bad_name",
      "x".repeat(64),
      "mcp_s6_server_t70_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_47c41c3b9188",
      inconsistent.slice(0, 64),
    ];
    const rawArguments = [
      ' { "a": 1 } ',
      '\uFEFF{ "b": 2 }',
      " ",
      "{",
      "[]",
      "{}",
      "{}",
    ];
    const wireArguments = [
      ' { "a": 1 } ',
      '{ "b": 2 }',
      "{}",
      "{}",
      "{}",
      "{}",
      "{}",
    ];
    const calls = names.map((name, i) => ({
      name,
      callId: `c${String(i)}`,
      argumentsJson: rawArguments[i],
    }));
    const request: InterfaceProviderRequest = {
      ...base,
      tools: [{ name: "known.tool", inputSchema: { type: "object" } }],
      messages: [
        { role: "assistant", content: null, toolCalls: calls },
        ...calls.map((call) => ({
          role: "tool" as const,
          callId: call.callId,
          content: "done",
        })),
      ],
    };
    for (const provider of [chat, responses, anthropic])
      await provider.streamResponse(request);
    expect(chatCreate.mock.calls[0][0].messages[0]).toMatchObject({
      tool_calls: expected.map((name, i) => ({
        function: { name, arguments: wireArguments[i] },
      })),
    });
    const input = responsesCreate.mock.calls[0][0].input;
    expect(Array.isArray(input) && input.slice(0, names.length)).toMatchObject(
      expected.map((name, i) => ({
        type: "function_call",
        name,
        arguments: wireArguments[i],
      })),
    );
    expect(anthropicCreate.mock.calls[0][0].messages[0]).toMatchObject({
      content: expected.map((name) => ({ type: "tool_use", name })),
    });
    expect(calls.map((call) => call.name)).toEqual(names);
    expect(calls.map((call) => call.argumentsJson)).toEqual(rawArguments);
  });
  it("retains clean branches and opaque provider data when repairing adjacent text", () => {
    const clean = Object.freeze({ text: "中文🚀" });
    const signed = Object.freeze({
      type: "thinking",
      thinking: "signed\ud800",
    });
    const reasoning = { encrypted_content: "cipher\ud800", text: "x\ud800" };
    const opaque = new Map<object, true | "encrypted_content">([
      [signed, true],
      [reasoning, "encrypted_content"],
    ]);
    expect(sanitizeWirePayload(clean)).toBe(clean);
    const source = Object.freeze([clean, signed, reasoning]);
    const result = sanitizeWirePayload(source, opaque);
    expect(result[0]).toBe(clean);
    expect(result[1]).toBe(signed);
    expect(result[2]).toEqual({
      encrypted_content: "cipher\ud800",
      text: "x�",
    });
    expect(reasoning.text).toBe("x\ud800");
  });

  it("retains Responses validation diagnostics when malformed history reaches ID replay", async () => {
    const provider = createOpenAIResponsesProvider(options);
    const create = vi
      .spyOn(provider.client.responses, "create")
      .mockResolvedValue({} as never);
    const validCall = { callId: "read:0", name: "read", argumentsJson: "{}" };
    for (const [message, cause] of [
      [null, { message: "Responses request: message must be an object" }],
      [
        { role: "assistant", toolCalls: "bad" },
        { message: "Responses request: toolCalls must be an array" },
      ],
      [
        { role: "assistant", toolCalls: [null] },
        { message: "Responses request: tool_call must be an object" },
      ],
      [
        { role: "assistant", modelState: {}, toolCalls: [validCall] },
        { name: "ZodError" },
      ],
    ] as const) {
      await expect(
        provider.streamResponse({ ...base, messages: [message as never] }),
      ).rejects.toMatchObject({
        name: "ModelRequestValidationError",
        cause,
      });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["chat", "responses", "anthropic"])(
    "rejects legacy history and custom calls on %s before sending",
    async (kind) => {
      const chat = createOpenAICompatibleProvider(options);
      const responses = createOpenAIResponsesProvider(options);
      const anthropic = createAnthropicProvider(options);
      const chatCreate = vi
        .spyOn(chat.client.chat.completions, "create")
        .mockResolvedValue({} as never);
      const responsesCreate = vi
        .spyOn(responses.client.responses, "create")
        .mockResolvedValue({} as never);
      const anthropicCreate = vi
        .spyOn(anthropic.client.messages, "create")
        .mockResolvedValue({} as never);
      const provider =
        kind === "chat" ? chat : kind === "responses" ? responses : anthropic;
      for (const message of [
        {
          role: "assistant",
          content: "hello",
          toolCalls: [
            { type: "custom", id: "c", custom: { name: "read", input: "x" } },
          ],
        },
        { role: "function", name: "read", content: "legacy" },
        {
          role: "assistant",
          content: "hello",
          function_call: { name: "read", arguments: "{}" },
        },
        { role: "assistant", content: "hello", tool_calls: [] },
      ])
        await expect(
          Promise.resolve().then(() =>
            provider.streamResponse({
              ...base,
              messages: [message],
            } as never),
          ),
        ).rejects.toThrow();
      expect(chatCreate).not.toHaveBeenCalled();
      expect(responsesCreate).not.toHaveBeenCalled();
      expect(anthropicCreate).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])("projects Chat calls (isError=%s)", async (flag) => {
    const provider = createOpenAICompatibleProvider(options);
    const create = vi
      .spyOn(provider.client.chat.completions, "create")
      .mockResolvedValue({} as never);
    await provider.streamResponse({
      ...base,
      messages: [
        {
          role: "system",
          name: "policy",
          content: [
            {
              type: "text",
              text: "",
              cacheControl: { type: "ephemeral", ttl: "5m" },
              prompt_cache_breakpoint: { mode: "explicit" },
            },
          ],
        },
        {
          role: "user",
          name: "reader",
          content: [
            {
              type: "image_url",
              image_url: { url: "data:image/png;base64,x", detail: "low" },
            },
            {
              type: "input_audio",
              input_audio: { data: "x", format: "wav" },
            },
            { type: "file", file: { filename: "a" } },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "refusal", refusal: "no" }],
          audio: { id: "audio_1" },
          refusal: null,
          reasoningText: "think",
          toolCalls: [
            { callId: "read:0", name: "read", argumentsJson: '{ "q": 1 }' },
          ],
        },
        { role: "tool", callId: "read:0", content: "", isError: flag },
      ],
      tools: [
        {
          name: "read",
          description: "read",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
    expect(create.mock.calls[0]?.[0].messages).toEqual([
      {
        role: "system",
        name: "policy",
        content: [
          {
            type: "text",
            text: "",
            cache_control: { type: "ephemeral", ttl: "5m" },
            prompt_cache_breakpoint: { mode: "explicit" },
          },
        ],
      },
      {
        role: "user",
        name: "reader",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,x", detail: "low" },
          },
          { type: "input_audio", input_audio: { data: "x", format: "wav" } },
          { type: "file", file: { filename: "a" } },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "refusal", refusal: "no" }],
        audio: { id: "audio_1" },
        refusal: null,
        reasoning_content: "think",
        tool_calls: [
          {
            id: "read_0_7ca597de",
            type: "function",
            function: { name: "read", arguments: '{ "q": 1 }' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "read_0_7ca597de",
        content: "(no tool output)",
      },
    ]);
    expect(create.mock.calls[0]?.[0].tools).toEqual([
      {
        type: "function",
        function: {
          name: "read",
          description: "read",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);
  });

  it("preserves flat parallel calls and their result IDs through Anthropic conversion", async () => {
    const provider = createAnthropicProvider(options);
    const create = vi
      .spyOn(provider.client.messages, "create")
      .mockResolvedValue({} as never);
    await provider.streamResponse({
      ...base,
      messages: [
        { role: "system", content: "policy" },
        { role: "developer", content: "constraint" },
        { role: "user", content: "look up 你好" },
        {
          role: "assistant",
          content: "checking",
          toolCalls: [
            {
              callId: "read:0",
              name: "lookup",
              argumentsJson: '{ "q": "你好" }',
            },
            { callId: "two", name: "lookup", argumentsJson: '{"q":"second"}' },
          ],
        },
        {
          role: "tool",
          callId: "two",
          content: "second result",
          isError: false,
        },
        { role: "tool", callId: "read:0", content: "", isError: true },
      ],
      tools: [
        {
          name: "lookup",
          description: "Find facts",
          inputSchema: {
            type: "object",
            properties: { q: { type: "string" } },
          },
        },
      ],
    });
    const sent = create.mock.calls[0][0];
    expect(sent.system).toBe("policy\n\nconstraint");
    expect(sent.messages).toEqual([
      { role: "user", content: "look up 你好" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          {
            type: "tool_use",
            id: "read_0_7ca597de",
            name: "lookup",
            input: { q: "你好" },
          },
          {
            type: "tool_use",
            id: "two",
            name: "lookup",
            input: { q: "second" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "two", content: "second result" },
          {
            type: "tool_result",
            tool_use_id: "read_0_7ca597de",
            is_error: true,
            content: "(no tool output)",
          },
        ],
      },
    ]);
    expect(sent.tools).toEqual([
      {
        name: "lookup",
        description: "Find facts",
        input_schema: { type: "object", properties: { q: { type: "string" } } },
      },
    ]);
  });

  it.each([
    { content: [] },
    { content: [{ type: "text", text: " " }] },
    {
      content: [
        {
          type: "text",
          text: "",
          cacheControl: { type: "ephemeral", ttl: "5m" },
          prompt_cache_breakpoint: { mode: "explicit" },
        },
      ],
    },
  ])(
    "sends a nonempty Anthropic tool result for $content",
    async ({ content }) => {
      const provider = createAnthropicProvider(options);
      const create = vi
        .spyOn(provider.client.messages, "create")
        .mockResolvedValue({} as never);
      await provider.streamResponse({
        ...base,
        messages: [{ role: "tool", callId: "c", content }],
      } as InterfaceProviderRequest);
      expect(create.mock.calls[0]?.[0].messages).toEqual([
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "c",
              content: "(no tool output)",
            },
          ],
        },
      ]);
    },
  );

  it.each([true, false])("Responses calls (isError=%s)", async (flag) => {
    const provider = createOpenAIResponsesProvider(options);
    const create = vi
      .spyOn(provider.client.responses, "create")
      .mockResolvedValue({} as never);
    await provider.streamResponse({
      ...base,
      messages: [
        {
          role: "assistant",
          content: null,
          toolCalls: [{ callId: "read:0", name: "read", argumentsJson: "{ }" }],
        },
        { role: "tool", callId: "read:0", content: "", isError: flag },
      ],
      tools: [{ name: "read", inputSchema: { type: "object" } }],
    });
    expect(create.mock.calls[0]?.[0].input).toEqual([
      {
        type: "function_call",
        call_id: "read_0_7ca597de",
        name: "read",
        arguments: "{ }",
      },
      {
        type: "function_call_output",
        call_id: "read_0_7ca597de",
        output: "(no tool output)",
      },
    ]);
    expect(create.mock.calls[0]?.[0].tools).toEqual([
      {
        type: "function",
        name: "read",
        parameters: { type: "object" },
        strict: false,
      },
    ]);
  });
});
