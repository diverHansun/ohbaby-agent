import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
} from "ohbaby-llm";
import { expect, it, vi } from "vitest";
import { createPersistentUiBackendClient } from "../../adapters/ui-persistent.js";
import { closeDatabase } from "../../services/database/index.js";

it("retains one change after an explicit switch, a failed first attempt and a SQLite reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ohbaby-history-replay-"));
  const home = join(dir, "config");
  await mkdir(home);
  const calls: InterfaceProviderRequest[] = [];
  vi.stubEnv("OHBABY_HOME", home);
  vi.stubEnv("OHBABY_FIXTURE_KEY", "fixture");
  await writeFile(
    join(home, "model.json"),
    JSON.stringify({
      schemaVersion: 2,
      activeProfileId: "fixture",
      models: [
        {
          id: "fixture",
          provider: "test",
          model: "gpt-6.2-sol",
          interfaceProvider: "openai-responses",
          baseUrl: "https://test.invalid/v1",
          apiKeyEnv: "OHBABY_FIXTURE_KEY",
          contextWindowTokens: 128000,
          maxOutputTokens: 512,
          reasoningCapabilities: {
            mode: "effort",
            wire: "openai",
            supportsDisabled: true,
            efforts: ["low", "medium"],
            temperature: "unsupported",
          },
          reasoning: { enabled: true, effort: "low" },
        },
      ],
    }),
  );
  const open = (): ReturnType<typeof createPersistentUiBackendClient> =>
    createPersistentUiBackendClient({
      dbPath: join(dir, "history.db"),
      workdir: dir,
      projectDirectory: dir,
      createLLMClient: (config): Promise<LLMClientInstance> =>
        Promise.resolve({
          config,
          provider: {
            id: config.provider,
            kind: config.interfaceProvider,
            client: {},
            isAbortError: () => false,
            conversationUpdateCapabilities: () => ({
              effort: true,
              tools: true,
            }),
            streamResponse(
              request: InterfaceProviderRequest,
            ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
              if (request.purpose === "agent-step") {
                calls.push(request);
                if (calls.length === 2)
                  throw Object.assign(
                    new Error("model temporarily unavailable"),
                    { status: 503, headers: { "retry-after-ms": "1" } },
                  );
              }
              return Promise.resolve(
                (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                  yield await Promise.resolve({
                    textDelta: "done",
                    finishReason: "stop" as const,
                  });
                })(),
              );
            },
          },
        }),
    });
  let client = open();
  try {
    const first = await client.submitPromptAndWait("First request");
    expect(first.prompt.status, JSON.stringify(first.prompt.error)).toBe(
      "succeeded",
    );
    const sessionId = first.prompt.sessionId;
    expect(calls[0]?.conversationProjection).toMatchObject({
      baseEffort: "low",
      updates: [],
    });
    await client.updateSessionReasoning({
      sessionId,
      reasoning: { enabled: true, effort: "medium" },
    });
    const second = await client.submitPromptAndWait("Second request", {
      sessionId,
    });
    expect(second.prompt.status, JSON.stringify(second.prompt.error)).toBe(
      "succeeded",
    );
    expect(calls).toHaveLength(3);
    const update = calls[1].conversationProjection;
    if (!update) throw new Error("Missing persisted projection");
    expect(update.updates).toHaveLength(1);
    expect(update.updates[0].effort).toBe("medium");
    expect(calls[1].messages[update.updates[0].beforeMessage]).toEqual({
      role: "user",
      content: "Second request",
    });
    expect(calls[2].conversationProjection).toEqual(update);
    await client.dispose();
    closeDatabase();
    client = open();
    const third = await client.submitPromptAndWait("Third request", {
      sessionId,
    });
    expect(third.prompt.status, JSON.stringify(third.prompt.error)).toBe(
      "succeeded",
    );
    expect(calls[3].conversationProjection).toEqual(update);
  } finally {
    await client.dispose();
    closeDatabase();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
