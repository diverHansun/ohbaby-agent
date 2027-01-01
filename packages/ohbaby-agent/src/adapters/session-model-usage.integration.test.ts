import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type {
  LLMClientInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { updateModelEntry } from "../config/llm/writer.js";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("refreshes final usage after a compact-window edit and applies the new limit on the next run", async () => {
  const home = await mkdtemp(join(tmpdir(), "compact-window-edit-"));
  vi.stubEnv("OHBABY_HOME", home);
  const model = {
    id: "a",
    provider: "test",
    model: "large",
    baseUrl: "https://a.invalid/v1",
    interfaceProvider: "openai-compatible",
    contextWindowTokens: 1_000_000,
    maxOutputTokens: 8192,
    apiKeyEnv: "MISSING_COMPACT_TEST_KEY",
  };
  await writeFile(
    join(home, "model.json"),
    JSON.stringify({ schemaVersion: 2, activeProfileId: "a", models: [model] }),
  );
  const calls: InterfaceProviderRequest[] = [];
  const client = createInProcessUiBackendClient({
    workdir: home,
    createLLMClient: (config) =>
      Promise.resolve({
        config,
        provider: {
          id: config.provider,
          kind: config.interfaceProvider,
          client: {},
          isAbortError: () => false,
          streamResponse(
            request: InterfaceProviderRequest,
          ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
            return Promise.resolve(
              (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                let textDelta = "done";
                if (
                  request.purpose === "agent-step" ||
                  request.purpose === "context-summary"
                ) {
                  calls.push(request);
                  if (calls.length === 1) {
                    await updateModelEntry("a", {
                      autoCompactWindowTokens: 40_000,
                    });
                  }
                  if (request.purpose === "context-summary")
                    textDelta = "compact checkpoint marker";
                  else if (calls.length <= 3)
                    textDelta = " word".repeat(36_000);
                }
                yield { textDelta, finishReason: "stop" };
              })(),
            );
          },
        },
      }),
  });
  const sessionId = "active";
  try {
    const first = await client.submitPromptAndWait("start", { sessionId });
    expect(first.prompt.status).toBe("succeeded");
    const usage = await client.getContextWindowUsage({ sessionId });
    expect(usage?.contextWindowTokens).toBe(1_000_000);
    expect(usage?.currentTokens).toBeGreaterThan(36_000);
    const next = await client.submitPromptAndWait("continue", { sessionId });
    expect(next.prompt.status).toBe("succeeded");
    expect(calls.map((c) => c.purpose)).toEqual([
      "agent-step",
      "context-summary",
      "agent-step",
    ]);
    expect(JSON.stringify(calls[2].messages)).toContain(
      "compact checkpoint marker",
    );
    expect(calls[2].maxTokens).toBe(8192);

    expect(
      (await client.getContextWindowUsage({ sessionId }))?.currentTokens,
    ).toBeGreaterThan(36_000);
    await updateModelEntry("a", { autoCompactWindowTokens: null });
    const last = await client.submitPromptAndWait("once more", { sessionId });
    expect(last.prompt.status).toBe("succeeded");
    expect(calls.slice(3).map((c) => c.purpose)).toEqual(["agent-step"]);
  } finally {
    await client.dispose();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "keeps the selected model window and counts completed requests from both models (queued=%s)",
  async (queued) => {
    const directory = await mkdtemp(join(tmpdir(), "model-usage-race-"));
    const home = join(directory, "config");
    await mkdir(home);
    vi.stubEnv("OHBABY_HOME", home);
    const entered = deferred();
    const release = deferred();
    await writeFile(join(directory, "note.txt"), "blue lantern");
    await writeFile(
      join(home, "model.json"),
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "a",
        models: [
          {
            id: "a",
            provider: "test",
            model: "large",
            baseUrl: "https://a.invalid/v1",
            interfaceProvider: "openai-compatible",
            contextWindowTokens: 128000,
            maxOutputTokens: 512,
          },
          {
            id: "b",
            provider: "test",
            model: "small",
            baseUrl: "https://b.invalid/v1",
            interfaceProvider: "openai-compatible",
            contextWindowTokens: 32000,
            maxOutputTokens: 512,
          },
        ],
      }),
    );
    const client = createInProcessUiBackendClient({
      workdir: directory,
      createLLMClient: (config): Promise<LLMClientInstance> => {
        let steps = 0;
        return Promise.resolve({
          config,
          provider: {
            id: config.provider,
            kind: config.interfaceProvider,
            client: {},
            isAbortError: (): boolean => false,
            streamResponse(
              request: InterfaceProviderRequest,
            ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
              const title = JSON.stringify(request).includes(
                "Write a short conversation title",
              );
              const step = title ? 0 : ++steps;
              return Promise.resolve(
                (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                  if (title) {
                    yield { textDelta: "Read note", finishReason: "stop" };
                    return;
                  }
                  if (config.model === "large" && step === 1) {
                    entered.resolve();
                    await release.promise;
                    yield {
                      toolCallDeltas: [
                        {
                          id: "read",
                          index: 0,
                          name: "read",
                          argumentsDelta: JSON.stringify({
                            file_path: join(directory, "note.txt"),
                          }),
                        },
                      ],
                      finishReason: "tool_calls",
                      tokenUsage: usage(),
                    };
                  } else {
                    yield {
                      textDelta: "done",
                      finishReason: "stop",
                      tokenUsage: usage(),
                    };
                  }
                })(),
              );
            },
          },
        });
      },
    });
    try {
      const first = await client.submitPromptAccepted("read note", {
        sessionId: "s",
        modelEntryId: "a",
      });
      await entered.promise;
      const second = queued
        ? await client.submitPromptAccepted("queued", { sessionId: "s" })
        : undefined;
      await client.updateSessionModel({ sessionId: "s", modelEntryId: "b" });
      expect(
        await client.getContextWindowUsage({ sessionId: "s" }),
      ).toMatchObject({ contextWindowTokens: 32000 });
      release.resolve();
      expect((await client.waitForPrompt(first.promptId)).prompt.status).toBe(
        "succeeded",
      );
      if (second)
        expect(
          (await client.waitForPrompt(second.promptId)).prompt.status,
        ).toBe("succeeded");
      expect
        .soft(
          (await client.getSnapshot()).contextWindowUsages?.find(
            (usage) => usage.sessionId === "s",
          ),
        )
        .toMatchObject({ contextWindowTokens: 32000 });
      expect
        .soft(await client.getContextWindowUsage({ sessionId: "s" }))
        .toMatchObject({ contextWindowTokens: 32000 });
      const priorSteps = queued ? 3 : 2;
      expect(await cacheUsage(client)).toMatchObject({
        accountedInputTokens: priorSteps * 90,
        latestCacheReadShare: 20 / 90,
      });
      expect(
        (await client.submitPromptAndWait("next", { sessionId: "s" })).prompt
          .status,
      ).toBe("succeeded");
      expect(await cacheUsage(client)).toMatchObject({
        accountedInputTokens: (priorSteps + 1) * 90,
        cacheReadTokens: (priorSteps + 1) * 20,
      });
    } finally {
      release.resolve();
      await client.dispose();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

function usage(): NonNullable<InterfaceProviderStreamEvent["tokenUsage"]> {
  return {
    inputTokens: 90,
    outputTokens: 10,
    totalTokens: 100,
    inputBreakdown: {
      uncached: 70,
      cacheRead: 20,
      cacheWrite: 0,
      observed: { cacheRead: true, cacheWrite: true },
    },
  };
}

async function cacheUsage(
  client: ReturnType<typeof createInProcessUiBackendClient>,
): Promise<unknown> {
  let usage: unknown;
  const unsubscribe = client.subscribeEvents((event) => {
    if (
      event.type === "command.result.delivered" &&
      event.output?.kind === "data" &&
      event.output.subject === "status"
    )
      usage = event.output.data.promptCacheUsage;
  });
  try {
    await client.executeCommand({
      argv: [],
      clientInvocationId: crypto.randomUUID(),
      commandId: "status",
      path: ["status"],
      raw: "/status",
      rawArgs: "",
      sessionId: "s",
      surface: "tui",
    });
    return usage;
  } finally {
    unsubscribe();
  }
}

it("does not cache a stale static window query after switching models", async () => {
  const { createBus } = await import("../bus/index.js");
  const { createMessageManager, createInMemoryMessageStore } =
    await import("../core/message/index.js");
  const directory = await mkdtemp(join(tmpdir(), "static-model-usage-race-"));
  vi.stubEnv("OHBABY_HOME", directory);
  await writeFile(
    join(directory, "model.json"),
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "a",
      models: ["a", "b"].map((id) => ({
        id,
        provider: "test",
        model: id,
        baseUrl: `https://${id}.invalid/v1`,
        interfaceProvider: "openai-compatible",
        contextWindowTokens: id === "a" ? 128000 : 32000,
        maxOutputTokens: 512,
      })),
    }),
  );
  const bus = createBus();
  const messages = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  const client = createInProcessUiBackendClient({
    bus,
    messageManager: messages,
    workdir: directory,
    initialSnapshot: {
      activeSessionId: "s",
      sessions: [
        {
          id: "s",
          title: "test",
          createdAt: "2026-10-26",
          updatedAt: "2026-10-26",
          messages: [],
        },
      ],
      runs: [],
      permissions: [],
      status: { kind: "idle" },
    },
    createLLMClient: (config) =>
      Promise.resolve({
        config,
        provider: {
          id: config.provider,
          kind: config.interfaceProvider,
          client: {},
          isAbortError: () => false,
          streamResponse: () => {
            throw new Error("Unexpected provider call");
          },
        },
      }),
  });
  const enteredA = deferred();
  const enteredB = deferred();
  const releaseA = deferred();
  const releaseB = deferred();
  let readA: ReturnType<typeof client.getContextWindowUsage> | undefined;
  let switchB: ReturnType<typeof client.updateSessionModel> | undefined;
  try {
    await client.initialize();
    // The loaded-MCP-tools rebuild also reads history once per session. This
    // test gates listBySession by call order for the model-switch race, so
    // keep that unrelated read out of the count (the session has no MCP tools).
    const { McpToolMenu } = await import("../mcp/index.js");
    vi.spyOn(McpToolMenu.prototype, "ensureLoaded").mockResolvedValue();
    const list = messages.listBySession.bind(messages);
    let calls = 0;
    vi.spyOn(messages, "listBySession").mockImplementation(async (...args) => {
      const call = ++calls;
      if (call === 1) {
        enteredA.resolve();
        await releaseA.promise;
      }
      if (call === 2) {
        enteredB.resolve();
        await releaseB.promise;
      }
      return list(...args);
    });
    readA = client.getContextWindowUsage({ sessionId: "s" });
    await enteredA.promise;
    switchB = client.updateSessionModel({ sessionId: "s", modelEntryId: "b" });
    await enteredB.promise;
    releaseA.resolve();
    await readA;
    releaseB.resolve();
    await switchB;
    expect(
      await client.getContextWindowUsage({ sessionId: "s" }),
    ).toMatchObject({ contextWindowTokens: 32000 });
    expect(
      (await client.getSnapshot()).contextWindowUsages?.find(
        (usage) => usage.sessionId === "s",
      ),
    ).toMatchObject({ contextWindowTokens: 32000 });
  } finally {
    releaseA.resolve();
    releaseB.resolve();
    await Promise.allSettled([readA, switchB]);
    await client.dispose();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
