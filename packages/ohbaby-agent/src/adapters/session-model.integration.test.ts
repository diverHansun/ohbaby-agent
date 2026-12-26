import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  LLMConfig,
  LLMClientInstance,
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import { closeDatabase } from "../services/database/index.js";
import {
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
} from "../services/session/index.js";
import { createPersistentUiBackendClient } from "./ui-persistent.js";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";

function entry(
  id: string,
  window = 128_000,
): import("../config/llm/model-document.js").ModelEntry {
  return {
    id,
    provider: id,
    model: `model-${id}`,
    baseUrl: `https://${id}.invalid/v1`,
    interfaceProvider: "openai-compatible",
    contextWindowTokens: window,
    maxOutputTokens: 512,
    reasoningCapabilities: {
      mode: "none",
      wire: "none",
      supportsDisabled: true,
    },
  };
}
function fake(
  config: LLMConfig,
  requests: { config: LLMConfig; request: InterfaceProviderRequest }[],
  beforeResponse: (
    config: LLMConfig,
    request: InterfaceProviderRequest,
  ) => Promise<void>,
  reply?: (
    request: InterfaceProviderRequest,
  ) => InterfaceProviderStreamEvent | undefined,
): LLMClientInstance {
  return {
    config,
    provider: {
      id: config.provider,
      kind: config.interfaceProvider,
      client: {},
      async streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        requests.push({ config, request });
        await beforeResponse(config, request);
        return (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
          yield await Promise.resolve(
            reply?.(request) ?? {
              textDelta: "A useful response",
              finishReason: "stop",
            },
          );
        })();
      },
      isAbortError: () => false,
    },
  };
}

describe("session model integration", () => {
  let beforeResponse: (
    config: LLMConfig,
    request: InterfaceProviderRequest,
  ) => Promise<void>;
  let beforeSubmit: () => Promise<void>;
  let directory: string;
  let home: string;
  let client: ReturnType<typeof createInProcessUiBackendClient>;
  const requests: { config: LLMConfig; request: InterfaceProviderRequest }[] =
    [];
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "session-model-"));
    home = join(directory, "config");
    await mkdir(home);
    vi.stubEnv("OHBABY_HOME", home);
    requests.length = 0;
    beforeSubmit = (): Promise<void> => Promise.resolve();
    beforeResponse = (): Promise<void> => Promise.resolve();
    await writeFile(
      join(home, "model.json"),
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "a",
        models: [entry("a"), entry("b", 32_000)],
      }),
    );
    client = createInProcessUiBackendClient({
      workdir: directory,
      beforePromptSubmit: () => beforeSubmit(),
      createLLMClient: (config): Promise<LLMClientInstance> =>
        Promise.resolve(
          fake(config, requests, (config, request) =>
            beforeResponse(config, request),
          ),
        ),
    });
  });
  afterEach(async () => {
    await client.dispose();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });
  it("persists the initial choice, routes each session independently, and reports its own window", async () => {
    const a = await client.submitPromptAndWait("one", { modelEntryId: "a" });
    const b = await client.submitPromptAndWait("two", { modelEntryId: "b" });
    expect(a.prompt.status).toBe("succeeded");
    expect(b.prompt.status).toBe("succeeded");
    const snapshot = await client.getSnapshot();
    expect(
      snapshot.sessions.find((s) => s.id === b.prompt.sessionId)?.modelEntryId,
    ).toBe("b");
    expect(
      await client.getCurrentModel({ sessionId: b.prompt.sessionId }),
    ).toMatchObject({ id: "b", source: "explicit", model: "model-b" });
    expect(
      await client.getContextWindowUsage({ sessionId: b.prompt.sessionId }),
    ).toMatchObject({ contextWindowTokens: 32_000 });
    expect(
      requests.some((r) => r.config.baseUrl === "https://a.invalid/v1"),
    ).toBe(true);
    expect(
      requests.some((r) => r.config.baseUrl === "https://b.invalid/v1"),
    ).toBe(true);
    expect(
      (
        JSON.parse(await readFile(join(home, "model.json"), "utf8")) as {
          activeProfileId: string;
        }
      ).activeProfileId,
    ).toBe("a");
  });
  it("keeps the admitted project model and instructions together when a session detaches during model preparation", async () => {
    const envName = "OHBABY_SCOPE_FIXTURE_KEY";
    vi.stubEnv(envName, undefined);
    await writeFile(join(home, ".env"), envName + "=global-fixture");
    await writeFile(join(directory, ".env"), envName + "=project-fixture");
    await writeFile(join(directory, "AGENTS.md"), "PROJECT_INSTRUCTION_MARKER");
    await writeFile(
      join(home, "model.json"),
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "a",
        models: ["a", "child"].map((id) => ({
          ...entry(id),
          apiKeyEnv: envName,
        })),
        subagentModel: { entryId: "child" },
      }),
    );
    let delegate = false;
    const persistent = createPersistentUiBackendClient({
      dbPath: join(home, "sessions.sqlite"),
      workdir: directory,
      createLLMClient: async (config) => {
        if (config.apiKey === "project-fixture")
          await commitSessionWorkspaceMove(
            planSessionWorkspaceMove(sessionId, null),
          );
        return fake(
          config,
          requests,
          () => Promise.resolve(),
          (request) => {
            if (
              !delegate ||
              request.purpose !== "agent-step" ||
              config.provider !== "a"
            )
              return;
            delegate = false;
            return {
              finishReason: "tool_calls",
              toolCallDeltas: [
                {
                  index: 0,
                  id: "scope-child",
                  name: "agent",
                  argumentsDelta: JSON.stringify({
                    action: "spawn",
                    name: "scope-child",
                    role: "generic",
                    prompt: "Confirm.",
                  }),
                },
              ],
            };
          },
        );
      },
    });
    const { id: sessionId } = await persistent.createSession();
    try {
      const run = async (text: string): Promise<void> => {
        expect(
          (await persistent.submitPromptAndWait(text, { sessionId })).prompt
            .status,
        ).toBe("succeeded");
      };
      await run("before detaching");
      const first = requests.find(
        ({ request }) => request.purpose === "agent-step",
      );
      expect(first?.config.apiKey).toBe("project-fixture");
      expect(JSON.stringify(first?.request.messages)).toContain(
        "PROJECT_INSTRUCTION_MARKER",
      );
      requests.length = 0;
      await persistent.setPermission({ sessionId, level: "full-access" });
      delegate = true;
      await run("after detaching");
      const second = requests.find(
        ({ request }) => request.purpose === "agent-step",
      );
      expect(second?.config.apiKey).toBe("global-fixture");
      await vi.waitFor(() => {
        expect(
          requests.find(({ config }) => config.provider === "child")?.config
            .apiKey,
        ).toBe("global-fixture");
      });
    } finally {
      await persistent.dispose();
      closeDatabase();
    }
  });
  it.each([
    "completed",
    "interrupted",
    "deleted",
    "fallback",
    "unavailable",
    "effort only",
    "implicit",
  ])(
    "uses the chat model and effort for an edited turn (%s)",
    async (scenario) => {
      const models = ["a", "b"].map(
        (id): ReturnType<typeof entry> => ({
          ...entry(id),
          reasoningCapabilities: {
            mode: "effort",
            wire: "openai",
            supportsDisabled: true,
            efforts: ["low", "high"],
          },
        }),
      );
      const configure = (entries: ReturnType<typeof entry>[]): Promise<void> =>
        writeFile(
          join(home, "model.json"),
          JSON.stringify({
            schemaVersion: 2,
            activeProfileId: entries[0].id,
            models: entries,
          }),
        );
      await configure(models);
      const entered = deferred();
      let block = scenario === "interrupted";
      beforeResponse = async (_, request): Promise<void> => {
        if (!block || request.purpose !== "agent-step") return;
        block = false;
        entered.resolve();
        await new Promise<void>((resolve) => {
          request.signal?.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      };
      const persistent = createPersistentUiBackendClient({
        dbPath: join(home, "edit.sqlite"),
        workdir: directory,
        createLLMClient: (config) =>
          Promise.resolve(fake(config, requests, beforeResponse)),
      });
      try {
        const { sessionId, promptId } = await persistent.submitPromptAccepted(
          "original",
          {
            modelEntryId: scenario === "implicit" ? undefined : "a",
            reasoning: { effort: "high" },
          },
        );
        if (scenario === "interrupted") {
          await entered.promise;
          const runId = (await persistent.getSnapshot()).prompts?.find(
            (p) => p.promptId === promptId,
          )?.runId;
          if (!runId) throw new Error("Missing running prompt");
          await persistent.abortRun(runId);
        }
        expect((await persistent.waitForPrompt(promptId)).prompt.status).toBe(
          scenario === "interrupted" ? "interrupted" : "succeeded",
        );
        if (scenario !== "effort only")
          await persistent.updateSessionModel({ sessionId, modelEntryId: "b" });
        await persistent.updateSessionReasoning({
          sessionId,
          reasoning: { effort: "low" },
        });
        const edit = { sessionId, promptId, text: "edited" };
        if (scenario === "unavailable") {
          await configure([{ ...models[1], needsConfiguration: true }]);
          await expect(persistent.rewindSession(edit)).rejects.toMatchObject({
            code: "MODEL_CONFIG_INCOMPLETE",
          });
          expect(
            (await persistent.getSessionView?.({ sessionId }))?.prompts.map(
              (p) => p.promptId,
            ),
          ).toContain(promptId);
          return;
        }
        if (scenario === "deleted") await configure([models[1]]);
        if (scenario === "fallback") await configure([models[0]]);
        const { prompt } = await persistent.rewindSession(edit);
        if (!prompt) throw new Error("Missing replacement");
        expect(
          (await persistent.waitForPrompt(prompt.promptId)).prompt.status,
        ).toBe("succeeded");
        expect(
          requests
            .filter(({ request }) => request.purpose === "agent-step")
            .map(({ config, request }) => [
              config.provider,
              request.reasoning?.effort,
            ]),
        ).toEqual([
          ["a", "high"],
          [
            scenario === "fallback" || scenario === "effort only" ? "a" : "b",
            "low",
          ],
        ]);
        if (scenario === "fallback")
          expect(
            (await persistent.getCurrentModel({ sessionId }))?.source,
          ).toBe("default");
      } finally {
        await persistent.dispose();
        closeDatabase();
      }
    },
  );
  it("switches one session without changing the default and can clear its explicit choice", async () => {
    const first = await client.submitPromptAndWait("one");
    const sessionId = first.prompt.sessionId;
    const updated = await client.updateSessionModel({
      sessionId,
      modelEntryId: "b",
    });
    expect(updated.modelEntryId).toBe("b");
    expect(await client.getCurrentModel()).toMatchObject({
      id: "a",
      source: "default",
    });
    expect(await client.getContextWindowUsage({ sessionId })).toMatchObject({
      contextWindowTokens: 32_000,
    });
    await expect(
      client.updateSessionModel({ sessionId, modelEntryId: "missing" }),
    ).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    expect(
      (await client.updateSessionModel({ sessionId, modelEntryId: null }))
        .modelEntryId,
    ).toBeUndefined();
  });
  it("falls back after deletion, clears the stale choice and publishes the removal notice", async () => {
    const events: unknown[] = [];
    client.subscribeEvents((event) => events.push(event));
    const first = await client.submitPromptAndWait("one", {
      modelEntryId: "b",
    });
    await writeFile(
      join(home, "model.json"),
      JSON.stringify({
        schemaVersion: 2,
        activeProfileId: "a",
        models: [entry("a")],
      }),
    );
    const next = await client.submitPromptAndWait("two", {
      sessionId: first.prompt.sessionId,
    });
    expect(next.prompt.status).toBe("succeeded");
    expect(
      (await client.getCurrentModel({ sessionId: first.prompt.sessionId }))?.id,
    ).toBe("a");
    expect(
      (await client.getSnapshot()).sessions.find(
        (s) => s.id === first.prompt.sessionId,
      )?.modelEntryId,
    ).toBeUndefined();
    expect(JSON.stringify(events)).toContain(
      `model:entry-removed:${first.prompt.sessionId}`,
    );
  });
  it("does not persist a later per-submission model while the first receipt is still waiting", async () => {
    const entered = deferred();
    const release = deferred();
    beforeSubmit = async (): Promise<void> => {
      entered.resolve();
      await release.promise;
    };
    try {
      const first = await client.submitPromptAccepted("first", {
        sessionId: "empty-queued",
        modelEntryId: "a",
      });
      await entered.promise;
      const second = await client.submitPromptAccepted("second", {
        sessionId: "empty-queued",
        modelEntryId: "b",
      });
      expect(
        (await client.getSnapshot()).sessions.find(
          (s) => s.id === "empty-queued",
        )?.modelEntryId,
      ).toBe("a");
      release.resolve();
      await client.waitForPrompt(first.promptId);
      await client.waitForPrompt(second.promptId);
    } finally {
      release.resolve();
    }
  });
  it.each(["explicit", "default"])(
    "keeps a %s queued snapshot while the active session switches",
    async (mode) => {
      const entered = deferred();
      const release = deferred();
      let held = false;
      const calls: string[] = [];
      beforeResponse = async (config, request): Promise<void> => {
        if (
          JSON.stringify(request).includes("Write a short conversation title")
        )
          return;
        calls.push(config.model);
        if (!held) {
          held = true;
          entered.resolve();
          await release.promise;
        }
      };
      try {
        const first = await client.submitPromptAccepted("first", {
          sessionId: "queued",
          ...(mode === "explicit" ? { modelEntryId: "a" } : {}),
        });
        await entered.promise;
        const second = await client.submitPromptAccepted("second", {
          sessionId: "queued",
        });
        await client.updateSessionModel({
          sessionId: "queued",
          modelEntryId: "b",
        });
        release.resolve();
        await client.waitForPrompt(first.promptId);
        expect(
          (await client.waitForPrompt(second.promptId)).prompt.status,
        ).toBe("succeeded");
        await client.submitPromptAndWait("third", { sessionId: "queued" });
        expect(calls).toEqual(["model-a", "model-a", "model-b"]);
      } finally {
        release.resolve();
      }
    },
  );
  it("runs another model while the first session is still active and preserves the old client after edits", async () => {
    const entered = deferred();
    const release = deferred();
    let held = false;
    beforeResponse = async (config, request): Promise<void> => {
      if (JSON.stringify(request).includes("Write a short conversation title"))
        return;
      if (config.model === "model-a" && !held) {
        held = true;
        entered.resolve();
        await release.promise;
      }
    };
    try {
      const first = await client.submitPromptAccepted("first", {
        sessionId: "one",
        modelEntryId: "a",
      });
      await entered.promise;
      await writeFile(
        join(home, "model.json"),
        JSON.stringify({
          schemaVersion: 2,
          activeProfileId: "a",
          models: [
            { ...entry("a"), baseUrl: "https://changed.invalid/v1" },
            entry("b"),
          ],
        }),
      );
      const other = await client.submitPromptAndWait("other", {
        sessionId: "two",
        modelEntryId: "b",
      });
      expect(other.prompt.status).toBe("succeeded");
      release.resolve();
      expect((await client.waitForPrompt(first.promptId)).prompt.status).toBe(
        "succeeded",
      );
      await client.submitPromptAndWait("again", { sessionId: "one" });
      expect(
        requests.some((r) => r.config.baseUrl === "https://changed.invalid/v1"),
      ).toBe(true);
      expect(requests[0].config.baseUrl).toBe("https://a.invalid/v1");
    } finally {
      release.resolve();
    }
  });
  it("starts without a default and executes an explicit valid entry", async () => {
    await writeFile(
      join(home, "model.json"),
      JSON.stringify({ models: [entry("a")] }),
    );
    const explicit = await client.submitPromptAndWait("explicit", {
      sessionId: "explicit",
      modelEntryId: "a",
    });
    expect(explicit.prompt.status).toBe("succeeded");
    const fallback = await client.submitPromptAndWait("default", {
      sessionId: "default",
    });
    expect(fallback.prompt.status).toBe("failed");
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
