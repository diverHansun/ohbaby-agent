import { describe, expect, it, vi } from "vitest";
import type { LLMClientInstance } from "ohbaby-llm";
import { sessionTitleGenerationFailed } from "../../observability/index.js";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import {
  cleanGeneratedSessionTitle,
  generateSessionTitle,
  TITLE_GENERATION_MAX_TOKENS,
} from "./title-generator.js";

describe("session title generator", () => {
  it("names skill intent independently of a long execution prompt", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createFakeLLMClient(
      [{ textDelta: "修复会话切换提示" }, { finishReason: "stop" }],
      requests,
    );
    await generateSessionTitle({
      firstUserMessage:
        "/private/skills/" + "execution instructions ".repeat(300),
      namingSource: {
        skillName: "using-superpowers",
        request: "修复切换会话时的恢复横幅 OPENAI_API_KEY=sk-secret-value",
      },
      llmClient: client,
    });
    expect(requests[0]?.maxTokens).toBe(200);
    expect(requests[0]?.messages).toHaveLength(2);
    const material = JSON.stringify(requests[0]?.messages[1]);
    expect(material).toContain("Skill: using-superpowers");
    expect(material).toContain("Request: 修复切换会话时的恢复横幅");
    expect(material).not.toContain("execution instructions");
    expect(material).not.toContain("sk-secret-value");
  });

  it.each([
    { skillName: "using-superpowers", request: "" },
    { skillName: "review", request: "Fix session switching // 中文注释" },
    {
      skillName: "review",
      request: "Fix recovery " + "x".repeat(2500) + " OPENAI_API_KEY=sk-hidden",
    },
  ])(
    "keeps skill-only and multilingual material readable with bounded redacted args",
    async (namingSource) => {
      const requests: InterfaceProviderRequest[] = [];
      await generateSessionTitle({
        firstUserMessage: "expanded unrelated prompt",
        namingSource,
        llmClient: createFakeLLMClient([{ finishReason: "stop" }], requests),
      });
      const user = requests[0]?.messages[1]?.content as string;
      expect(user).toContain(`Skill: ${namingSource.skillName}`);
      expect(user).toContain(`Request: ${namingSource.request.slice(0, 30)}`);
      expect(user.length).toBeLessThan(2250);
      expect(user).not.toContain("sk-hidden");
    },
  );

  it.each([
    [
      "修复切换会话时显示“Recovering conversation”",
      "修复切换会话时显示“Recovering conversation”",
    ],
    ['Fix the "Recovering conversation"', 'Fix the "Recovering conversation"'],
    ["“修复会话切换”", "修复会话切换"],
    ["\"Fix 'quoted' text\"", "Fix 'quoted' text"],
    ["“First phrase” and “last phrase”", "“First phrase” and “last phrase”"],
  ])(
    "preserves embedded quotes while stripping whole-title wrappers: %s",
    (raw, expected) => {
      expect(cleanGeneratedSessionTitle(raw)).toBe(expected);
    },
  );

  it("cleans model wrappers from generated titles", () => {
    expect(
      cleanGeneratedSessionTitle(
        '<think>pick short words</think>\n```json\n{"title":"\\"修复登录超时\\""}\n```',
      ),
    ).toBe("修复登录超时");
    expect(cleanGeneratedSessionTitle("- Refactor session picker")).toBe(
      "Refactor session picker",
    );
  });

  it("caps title output per request without touching the client config", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createFakeLLMClient(
      [
        { textDelta: "<think>hidden</think>" },
        { textDelta: '{"title":"Sessions UI cards"}' },
        { finishReason: "stop" },
      ],
      requests,
    );

    const title = await generateSessionTitle({
      firstUserMessage: "Please fix sessions. OPENAI_API_KEY=sk-secret-value",
      llmClient: client,
      sessionId: "session_1",
    });

    expect(title).toBe("Sessions UI cards");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      maxTokens: TITLE_GENERATION_MAX_TOKENS,
      model: "active-model",
      purpose: "session-title",
      sessionId: "session_1",
      temperature: 0.8,
    });
    expect(client.config.maxTokens).toBe(8192);
    expect(requests[0]?.tools ?? []).toHaveLength(0);
    expect(requests[0]?.promptCache.key).toBeUndefined();
    expect(JSON.stringify(requests[0].messages)).toContain("[redacted]");
    expect(JSON.stringify(requests[0].messages)).not.toContain(
      "sk-secret-value",
    );
  });

  it("keeps the provisional title when the provider exhausts its output budget", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createFakeLLMClient(
      [{ textDelta: "Incomplete title" }, { finishReason: "length" }],
      requests,
    );
    await expect(
      generateSessionTitle({
        firstUserMessage: "Name the task",
        llmClient: client,
      }),
    ).resolves.toBeNull();
    expect(requests).toHaveLength(1);
  });

  it("does not persist the empty-response placeholder as a generated title", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createFakeLLMClient([{ finishReason: "stop" }], requests);

    await expect(
      generateSessionTitle({
        firstUserMessage: "hello?之前我们讨论了什么？",
        llmClient: client,
      }),
    ).resolves.toBeNull();
  });

  it("accepts canonical auxiliary usage without exposing it as session state", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createFakeLLMClient(
      [
        { textDelta: "Cache-aware title" },
        {
          finishReason: "stop",
          tokenUsage: {
            inputBreakdown: {
              cacheRead: 80,
              cacheWrite: 0,
              observed: { cacheRead: true, cacheWrite: false },
              uncached: 20,
            },
            inputTokens: 100,
            outputTokens: 3,
            totalTokens: 103,
          },
        },
      ],
      requests,
    );

    await expect(
      generateSessionTitle({ firstUserMessage: "Name it", llmClient: client }),
    ).resolves.toBe("Cache-aware title");
  });

  it("emits a structured diagnostic when title generation fails", async () => {
    const failure = new Error("provider offline");
    const client = createRejectingLLMClient(failure);
    const emit = vi.fn();

    await expect(
      generateSessionTitle({
        firstUserMessage: "Please name this session",
        llmClient: client,
        logger: { emit },
      }),
    ).resolves.toBeNull();

    expect(emit).toHaveBeenCalledWith(sessionTitleGenerationFailed, {
      error: expect.objectContaining({
        name: "ProviderRequestError",
        cause: failure,
      }) as unknown,
    });
  });

  it("does not let an injected logger failure replace the product result", async () => {
    const client = createRejectingLLMClient(new Error("provider offline"));

    await expect(
      generateSessionTitle({
        firstUserMessage: "Please name this session",
        llmClient: client,
        logger: {
          emit(): never {
            throw new Error("diagnostics adapter failed");
          },
        },
      }),
    ).resolves.toBeNull();
  });

  it("stays silent on process stderr when no logger is injected", async () => {
    const write = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const client = createRejectingLLMClient(new Error("provider offline"));

      await expect(
        generateSessionTitle({
          firstUserMessage: "Please name this session",
          llmClient: client,
        }),
      ).resolves.toBeNull();

      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it("clears the timeout on external abort even if the provider never settles", async () => {
    vi.useFakeTimers();
    try {
      const requests: InterfaceProviderRequest[] = [];
      const controller = new AbortController();
      const title = generateSessionTitle({
        firstUserMessage: "Name it",
        llmClient: createNeverResolvingLLMClient(requests),
        signal: controller.signal,
      });
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      controller.abort();
      expect(requests[0]?.signal?.aborted).toBe(true);
      await expect(title).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles a late provider AbortError silently after external cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const client = createFakeLLMClient([], []);
      const providerAbort = vi.fn(
        () => new DOMException("Provider aborted", "AbortError"),
      );
      vi.spyOn(client.provider, "streamResponse").mockImplementation(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                setImmediate(() => {
                  reject(providerAbort());
                });
              },
              { once: true },
            );
          }),
      );
      const controller = new AbortController();
      const emit = vi.fn();
      const title = generateSessionTitle({
        firstUserMessage: "Name it",
        llmClient: client,
        logger: { emit },
        signal: controller.signal,
      });
      controller.abort();
      await expect(title).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(providerAbort).toHaveBeenCalledOnce();
      expect(unhandled).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }
  });

  it("returns null when title generation times out", async () => {
    const requests: InterfaceProviderRequest[] = [];
    const client = createNeverResolvingLLMClient(requests);

    await expect(
      generateSessionTitle({
        firstUserMessage: "Please name this session",
        llmClient: client,
        timeoutMs: 1,
      }),
    ).resolves.toBeNull();
    expect(requests[0]?.signal?.aborted).toBe(true);
  });
});

function createFakeLLMClient(
  events: readonly InterfaceProviderStreamEvent[],
  requests: InterfaceProviderRequest[],
): LLMClientInstance<{ readonly kind: "fake" }> {
  return {
    config: {
      modelProfiles: [
        {
          model: "active-model",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
      apiKeyEnv: "ACTIVE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 8192,
      model: "active-model",
      provider: "active-provider",
      temperature: 0.8,
    },
    provider: {
      client: { kind: "fake" },
      id: "active-provider",
      isAbortError(): boolean {
        return false;
      },
      kind: "openai-compatible",
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        requests.push(request);
        return Promise.resolve(createProviderStream(events));
      },
    },
  };
}

function createRejectingLLMClient(
  error: Error,
): LLMClientInstance<{ readonly kind: "fake" }> {
  const requests: InterfaceProviderRequest[] = [];
  const client = createFakeLLMClient([], requests);
  return {
    ...client,
    provider: {
      ...client.provider,
      streamResponse(): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        return Promise.reject(error);
      },
    },
  };
}

function createNeverResolvingLLMClient(
  requests: InterfaceProviderRequest[],
): LLMClientInstance<{ readonly kind: "fake" }> {
  const client = createFakeLLMClient([], requests);
  return {
    ...client,
    provider: {
      ...client.provider,
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        requests.push(request);
        return new Promise(() => {
          // Keep this provider pending so the timeout path owns completion.
        });
      },
    },
  };
}

function createProviderStream(
  events: readonly InterfaceProviderStreamEvent[],
): AsyncIterable<InterfaceProviderStreamEvent> {
  return (async function* (): AsyncGenerator<
    InterfaceProviderStreamEvent,
    void,
    unknown
  > {
    for (const event of events) {
      yield await Promise.resolve(event);
    }
  })();
}
