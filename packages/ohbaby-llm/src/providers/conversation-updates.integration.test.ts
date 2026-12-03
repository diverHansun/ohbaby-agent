import { afterEach, describe, expect, it, vi } from "vitest";
import { createLLMClientFromConfig } from "../client/client.js";
import { resolvePreparedRequestSettings } from "../client/streaming.js";
import { createInterfaceProvider } from "./index.js";
import {
  resolveRequestReasoning,
  type ResolvedReasoning,
} from "./reasoning.js";
import type {
  CreateInterfaceProviderOptions,
  InterfaceProviderRequest,
  ModelToolDefinition,
} from "./types.js";

const responses = {
  id: "sample",
  interfaceProvider: "openai-responses",
  model: "assistant",
  conversationUpdateModel: "assistant",
  apiKey: "opaque-fixture-credential",
  baseUrl: "https://responses.example.test/gateway",
} as const;
const anthropic = {
  ...responses,
  interfaceProvider: "anthropic",
  baseUrl: "https://messages.example.test/gateway/v1/",
} as const;

type Route = CreateInterfaceProviderOptions & {
  readonly model: string;
  readonly interfaceProvider: NonNullable<
    CreateInterfaceProviderOptions["interfaceProvider"]
  >;
};
function high(route: Route): ResolvedReasoning {
  return resolveRequestReasoning({
    ...route,
    provider: route.id,
    modelProfiles: [
      {
        model: route.model,
        contextWindowTokens: 4096,
        reasoningCapabilities: {
          mode: "effort",
          wire:
            route.interfaceProvider === "anthropic"
              ? "anthropic-adaptive"
              : "openai",
          supportsDisabled: true,
          efforts: ["low", "medium", "high"],
        },
      },
    ],
    reasoning: { effort: "high" },
    maxTokens: 4096,
  });
}
const base: InterfaceProviderRequest = {
  model: responses.model,
  maxTokens: 4096,
  purpose: "agent-step",
  promptCache: { strategy: "observe-only", reason: "fixture" },
  messages: [
    { role: "system", content: "Stable" },
    { role: "user", content: "One" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "Two" },
  ],
};
const read: ModelToolDefinition = {
  name: "read",
  description: "Read",
  inputSchema: { type: "object" },
};
const search: ModelToolDefinition = {
  name: "search",
  description: "Search",
  inputSchema: { type: "object" },
};
interface CapturedRequest {
  url: URL;
  body: Record<string, unknown>;
  headers: Headers;
}
function capture(): CapturedRequest[] {
  const calls: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    (resource: Request | string | URL, init?: RequestInit) => {
      const url = new URL(
        resource instanceof Request ? resource.url : resource.toString(),
      );
      if (typeof init?.body !== "string")
        throw new Error("Expected SDK JSON request body.");
      calls.push({
        url,
        body: JSON.parse(init.body) as Record<string, unknown>,
        headers: new Headers(init.headers),
      });
      return Promise.resolve(
        new Response("", { headers: { "content-type": "text/event-stream" } }),
      );
    },
  );
  return calls;
}
afterEach(() => vi.unstubAllGlobals());

describe("SDK conversation update requests", () => {
  it("preserves Responses' top-level settings and places both changes at their model-message boundary", async () => {
    const calls = capture();
    const provider = createInterfaceProvider(responses);
    await provider.streamResponse({
      ...base,
      reasoning: high(responses),
      tools: [read, search],
      conversationProjection: {
        baseEffort: "low",
        baseTools: [read],
        updates: [{ beforeMessage: 3, effort: "high", tools: [search] }],
      },
    });
    expect(calls[0].url.href).toBe(
      "https://responses.example.test/gateway/responses",
    );
    const wireRead = {
      type: "function",
      name: "read",
      description: "Read",
      parameters: { type: "object" },
      strict: false,
    };
    const wireSearch = { ...wireRead, name: "search", description: "Search" };
    expect(calls[0].body).toMatchObject({
      reasoning: { effort: "low" },
      instructions: "Stable",
      tools: [wireRead],
      input: [
        { role: "user", content: "One" },
        { role: "assistant", content: "ok" },
        { type: "configuration_update", reasoning: { effort: "high" } },
        { type: "additional_tools", role: "developer", tools: [wireSearch] },
        { role: "user", content: "Two" },
      ],
    });
    await provider.streamResponse({
      ...base,
      reasoning: high(responses),
      conversationProjection: {
        updates: [{ beforeMessage: 3, effort: "high" }],
      },
    });
    expect(calls[1].body).not.toHaveProperty("reasoning");
  });

  it("replays Responses disable and re-enable controls with the SDK's native effort values", async () => {
    const calls = capture();
    const provider = createInterfaceProvider(responses);
    const request = {
      ...base,
      reasoning: high(responses),
      conversationProjection: {
        baseEffort: "low",
        updates: [
          { beforeMessage: 1, effort: "none" },
          { beforeMessage: 3, effort: "medium" },
        ],
      },
    };
    await provider.streamResponse(request);
    expect(calls[0].body.input).toEqual([
      { type: "configuration_update", reasoning: { effort: "none" } },
      { role: "user", content: "One" },
      { role: "assistant", content: "ok" },
      { type: "configuration_update", reasoning: { effort: "medium" } },
      { role: "user", content: "Two" },
    ]);
    for (const conversationProjection of [
      { baseEffort: "custom", updates: [] },
      { baseEffort: "low", updates: [{ beforeMessage: 1, effort: "custom" }] },
    ])
      await expect(
        provider.streamResponse({ ...request, conversationProjection }),
      ).rejects.toThrow(/unsupported native Responses reasoning effort/);
    expect(calls).toHaveLength(1);
  });

  it.each(["anthropic-top-level-auto", "observe-only"] as const)(
    "sends beta effort in place while preserving the %s cache policy",
    async (policy) => {
      const route = anthropic;
      const calls = capture();
      const provider = createInterfaceProvider(route);
      const request: InterfaceProviderRequest = {
        ...base,
        model: route.model,
        reasoning: high(route),
        promptCache: { strategy: policy, reason: "fixture" },
        conversationProjection: { baseEffort: "low", updates: [] },
      };
      await provider.streamResponse(request);
      await provider.streamResponse({
        ...request,
        conversationProjection: {
          baseEffort: "low",
          updates: [{ beforeMessage: 3, effort: "high" }],
        },
      });
      const wire = calls[1];
      for (const call of calls) {
        expect(call.url.href).toBe(
          "https://messages.example.test/gateway/v1/messages?beta=true",
        );
        expect(call.headers.get("anthropic-beta")).toContain(
          "mid-conversation-output-config-2026-07-01",
        );
      }
      expect(wire.body).toMatchObject({
        thinking: { type: "adaptive" },
        output_config: { effort: "low" },
        messages: [
          { role: "user", content: "One" },
          { role: "assistant", content: "ok" },
          { role: "system", content: [], output_config: { effort: "high" } },
          { role: "user", content: "Two" },
        ],
      });
      const cacheControl = { type: "ephemeral" };
      if (policy === "anthropic-top-level-auto")
        expect(wire.body).toMatchObject({
          cache_control: cacheControl,
          system: [
            { cache_control: cacheControl, type: "text", text: "Stable" },
          ],
        });
      else expect(JSON.stringify(wire.body)).not.toContain("cache_control");
      expect(wire.body.system).toEqual(calls[0].body.system);
    },
  );

  it("preserves a signed tool call and marks the last tool result before the summary, skipping an effort control", async () => {
    const calls = capture();
    const provider = createInterfaceProvider(anthropic);
    const request: InterfaceProviderRequest = {
      ...base,
      model: anthropic.model,
      reasoning: high(anthropic),
      purpose: "context-summary",
      messages: [
        { role: "system", content: "Stable" },
        { role: "user", content: "One" },
        {
          role: "assistant",
          toolCalls: [{ callId: "a", name: "read", argumentsJson: "{}" }],
          modelState: {
            version: 1,
            origin: {
              provider: anthropic.id,
              model: anthropic.model,
              endpoint: anthropic.baseUrl,
              protocol: "anthropic",
            },
            estimate: { tokens: 5, source: "reasoning" },
            output: {
              protocol: "anthropic",
              items: [
                {
                  type: "thinking",
                  thinking: "check",
                  signature: "fixture-signature",
                },
                { type: "tool_use", name: "read", id: "a", input: {} },
              ],
            },
          },
        },
        { role: "tool", callId: "a", content: "file" },
        { role: "user", content: "Summarize" },
      ],
      promptCache: {
        strategy: "anthropic-top-level-auto",
        reason: "fixture",
        messageBoundary: 3,
      },
      conversationProjection: {
        baseEffort: "low",
        updates: [{ beforeMessage: 4, effort: "high" }],
      },
    };
    await provider.streamResponse(request);
    expect(calls[0].body).not.toHaveProperty("cache_control");
    expect(calls[0].body.messages).toEqual([
      { role: "user", content: "One" },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "check",
            signature: "fixture-signature",
          },
          { type: "tool_use", name: "read", id: "a", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "a",
            content: "file",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
      { role: "system", content: [], output_config: { effort: "high" } },
      { role: "user", content: "Summarize" },
    ]);
  });

  it.each([undefined, false, true])(
    "prepares and guards updates using the selected profile setting %s",
    async (conversationUpdates) => {
      const client = createLLMClientFromConfig({
        ...responses,
        provider: responses.id,
        maxTokens: 1000,
        conversationUpdates,
        promptCache: "auto",
        modelProfiles: [
          {
            model: responses.model,
            contextWindowTokens: 4096,
            reasoningCapabilities: {
              mode: "effort",
              wire: "openai",
              supportsDisabled: true,
              efforts: ["low", "medium", "high"],
            },
          },
        ],
      });
      expect(
        resolvePreparedRequestSettings(client).conversationCapabilities,
      ).toEqual(
        conversationUpdates ? { effort: true, tools: true } : undefined,
      );
      expect(
        client.provider.conversationUpdateCapabilities?.(
          "another-model",
          high(responses),
        ),
      ).toEqual({ effort: false, tools: false });
      if (!conversationUpdates) {
        const calls = capture();
        await expect(
          client.provider.streamResponse({
            ...base,
            conversationProjection: { updates: [] },
          }),
        ).rejects.toThrow(/unsupported/);
        expect(calls).toHaveLength(0);
      }
    },
  );

  it("leaves Chat and non-adaptive Messages on top-level settings", () => {
    const chat = createInterfaceProvider({
      ...responses,
      interfaceProvider: "openai-compatible",
    });
    expect(
      chat.conversationUpdateCapabilities?.(responses.model, high(responses)),
    ).toBeUndefined();
    const messages = createInterfaceProvider(anthropic);
    const effort = high(anthropic);
    for (const reasoning of [
      undefined,
      { ...effort, mode: "disabled" as const },
      { ...effort, wire: "anthropic-budget" as const },
    ])
      expect(
        messages.conversationUpdateCapabilities?.(anthropic.model, reasoning),
      ).toEqual({ effort: false, tools: false });
  });
});
