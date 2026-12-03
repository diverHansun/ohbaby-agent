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

it("freezes effort for a steered active run, then replays the next run’s switch after retry and SQLite reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ohbaby-history-replay-"));
  const home = join(dir, "config");
  await mkdir(home);
  const calls: InterfaceProviderRequest[] = [];
  let finishFirstStep!: () => void;
  const firstStepGate = new Promise<void>((resolve) => {
    finishFirstStep = resolve;
  });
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
                if (calls.length === 3)
                  throw Object.assign(
                    new Error("model temporarily unavailable"),
                    { status: 503, headers: { "retry-after-ms": "1" } },
                  );
              }
              return Promise.resolve(
                (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                  if (request.purpose === "agent-step" && calls.length === 1)
                    await firstStepGate;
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
    const first = await client.submitPromptAccepted("First request");
    const { sessionId } = first;
    await vi.waitFor(
      () => {
        expect(calls).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    const run = (await client.getSnapshot()).runs.find(
      (item) => item.sessionId === sessionId,
    );
    if (!run) throw new Error("Missing active run");
    expect(calls[0].conversationProjection).toMatchObject({
      baseEffort: "low",
      updates: [],
    });
    await client.updateSessionReasoning({
      sessionId,
      reasoning: { enabled: true, effort: "medium" },
    });
    const queued = await client.submitPromptAccepted(
      "Steer this running request",
      { sessionId },
    );
    const steered = await client.steerQueuedPrompt({
      promptId: queued.promptId,
      expectedRunId: run.id,
      clientRequestId: "steer-effort-fixture",
    });
    expect(steered.status).toBe("steered");
    finishFirstStep();
    const completion = await client.waitForPrompt(first.promptId);
    expect(completion.prompt.status).toBe("succeeded");
    expect(calls).toHaveLength(2);
    expect(calls[1].messages).toContainEqual({
      role: "user",
      content: "Steer this running request",
    });
    expect(calls[1].reasoning?.effort).toBe("low");
    expect(calls[1].conversationProjection).toEqual(
      calls[0].conversationProjection,
    );
    const second = await client.submitPromptAndWait("Second request", {
      sessionId,
    });
    expect(second.prompt.status, JSON.stringify(second.prompt.error)).toBe(
      "succeeded",
    );
    expect(calls).toHaveLength(4);
    const update = calls[2].conversationProjection;
    if (!update) throw new Error("Missing persisted projection");
    expect(update.updates).toHaveLength(1);
    expect(update.updates[0].effort).toBe("medium");
    expect(calls[2].messages[update.updates[0].beforeMessage]).toEqual({
      role: "user",
      content: "Second request",
    });
    expect(calls[3].conversationProjection).toEqual(update);
    await client.dispose();
    closeDatabase();
    client = open();
    const third = await client.submitPromptAndWait("Third request", {
      sessionId,
    });
    expect(third.prompt.status, JSON.stringify(third.prompt.error)).toBe(
      "succeeded",
    );
    expect(calls[4].conversationProjection).toEqual(update);
  } finally {
    finishFirstStep();
    await client.dispose();
    closeDatabase();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
