import { InMemoryShellJobStore } from "../shell-jobs/store.js";
import { SkillLoader } from "../skill/loader.js";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
  readFile,
  utimes,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
  LLMClientInstance,
} from "ohbaby-llm";
import { createInProcessUiBackendClient } from "./ui-inprocess.js";
import { McpManager } from "../mcp/index.js";
import type { McpServersConfig } from "../config/mcp/types.js";
import type { McpClientLike } from "../mcp/types.js";
import {
  getSearchConfig,
  _SearchConfigManager,
} from "../config/tools/search/index.js";
import * as compositionModule from "./ui-runtime/composition.js";
import type { UiEvent } from "ohbaby-sdk";
import { RuntimeSwitchPendingError } from "./ui-inprocess/runtime-controller.js";
import { coordinateModelConfig } from "../config/llm/config-coordination.js";
import { updateHistorySettings } from "../config/tools/history/index.js";
import { historyConfigReadFailed } from "../observability/events.js";

async function json(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

function recordingClient(
  requests: InterfaceProviderRequest[],
  gate?: { entered: () => void; wait: Promise<void> },
): LLMClientInstance {
  return {
    config: {
      provider: "local",
      model: "fixed",
      baseUrl: "http://localhost.invalid/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 128,
      temperature: 0,
      modelProfiles: [
        {
          model: "fixed",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
    },
    provider: {
      id: "local",
      kind: "openai-compatible",
      client: {},
      isAbortError: () => false,
      streamResponse(
        request,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        const title = JSON.stringify(request).includes(
          "Write a short conversation title",
        );
        if (!title) requests.push(request);
        return Promise.resolve(
          (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
            if (!title && gate) {
              gate.entered();
              await gate.wait;
            }
            const last = request.messages.findLast(
              (message) =>
                message.role !== "user" || typeof message.content === "string",
            );
            if (!title && last?.content === "Find installed skills") {
              yield {
                finishReason: "tool_calls",
                toolCallDeltas: [
                  {
                    index: 0,
                    id: crypto.randomUUID(),
                    name: "find_skills",
                    argumentsDelta: JSON.stringify({ query: "skill" }),
                  },
                ],
              };
              return;
            }
            yield {
              textDelta: title ? "Title" : "Done",
              finishReason: "stop" as const,
            };
          })(),
        );
      },
    },
  };
}

function localMcp(name: string, onDisconnect: () => void): McpClientLike {
  return {
    name,
    config: {
      type: "stdio",
      command: "fake",
      args: [],
      enabled: true,
      trust: false,
      timeout: 5000,
    },
    connect: () => Promise.resolve(),
    disconnect: (): Promise<void> => {
      onDisconnect();
      return Promise.resolve();
    },
    getStatus: () => ({ status: "connected", toolCount: 1 }),
    listTools: () =>
      Promise.resolve([
        {
          name: "echo",
          description: `Tool from ${name}`,
          inputSchema: { type: "object" },
        },
      ]),
    callTool: () =>
      Promise.resolve({ content: [{ type: "text", text: name }] }),
  };
}

describe("settings propagation through the shared production backend", () => {
  let root: string;
  let globalRoot: string;
  let skillRevision = 0;
  const clients: ReturnType<typeof createInProcessUiBackendClient>[] = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ohbaby-settings-refresh-"));
    globalRoot = join(root, "global");
    vi.stubEnv("OHBABY_HOME", globalRoot);
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("USERPROFILE", join(root, "home"));
    vi.stubEnv("CODEX_HOME", join(root, "codex"));
    vi.stubEnv("TAVILY_API_KEY", "local-test-key");
    _SearchConfigManager.resetInstance();
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.dispose()));
    await McpManager.disposeAll();
    _SearchConfigManager.resetInstance();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  it.each(["corrupt JSON", "unreadable file"] as const)(
    "T12 recovers from %s and applies history only at new run admission",
    async (invalid) => {
      const workdir = join(root, "history-project");
      await mkdir(workdir);
      const file = join(globalRoot, "tools", "history.json");
      await mkdir(dirname(file), { recursive: true });
      if (invalid === "unreadable file") await mkdir(file);
      else await writeFile(file, "{");
      const requests: InterfaceProviderRequest[] = [];
      const emit = vi.fn();
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      let hold = false;
      const client = createInProcessUiBackendClient({
        workdir,
        logger: { emit },
        llmClient: recordingClient(requests, {
          entered: () => {
            if (hold) enter();
          },
          get wait() {
            return hold ? wait : Promise.resolve();
          },
        }),
      });
      clients.push(client);
      const options = { sessionId: "settings-history" };
      const hasHistory = (request: InterfaceProviderRequest): boolean =>
        request.tools?.some(({ name }) => name === "history") ?? false;
      expect(
        (await client.submitPromptAndWait("First turn", options)).prompt.status,
      ).toBe("succeeded");
      expect(requests.map(hasHistory)).toEqual([false]);
      expect(emit).toHaveBeenCalledWith(
        historyConfigReadFailed,
        expect.anything(),
      );

      await rm(file, { recursive: true });
      await json(file, { enabled: true }); // No notification.
      hold = true;
      const inFlight = client.submitPromptAndWait(
        "Find installed skills",
        options,
      );
      try {
        await entered;
        expect(requests.map(hasHistory)).toEqual([false, true]);
        await updateHistorySettings({ enabled: false });
        await client.notifySettingsChanged(["history"]);
      } finally {
        hold = false;
        release();
        expect((await inFlight).prompt.status).toBe("succeeded");
      }
      expect(requests.map(hasHistory)).toEqual([false, true, true]);
      expect(
        (await client.submitPromptAndWait("Next turn", options)).prompt.status,
      ).toBe("succeeded");
      expect(requests.map(hasHistory)).toEqual([false, true, true, false]);
    },
  );
  async function skill(
    directory: string,
    name: string,
    description: string,
    body = "Original body",
  ): Promise<string> {
    const file = join(directory, name, "SKILL.md");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`,
    );
    // Deterministic signature changes even on coarse timestamp filesystems.
    const stamp = new Date(Date.now() + ++skillRevision * 1000);
    await utimes(file, stamp, stamp);
    return file;
  }
  function backend(
    workdir: string,
    requests: InterfaceProviderRequest[],
  ): ReturnType<typeof createInProcessUiBackendClient> {
    const client = createInProcessUiBackendClient({
      workdir,
      llmClient: recordingClient(requests),
    });
    clients.push(client);
    return client;
  }
  async function searchSkills(
    client: ReturnType<typeof backend>,
    requests: InterfaceProviderRequest[],
    sessionId: string,
  ): Promise<string> {
    const { prompt } = await client.submitPromptAndWait(
      "Find installed skills",
      { sessionId },
    );
    expect(prompt.status).toBe("succeeded");
    const result = requests.at(-1)?.messages.at(-1);
    if (result?.role !== "tool" || typeof result.content !== "string") {
      throw new Error("Expected find_skills result on the following request");
    }
    return result.content;
  }
  it("reloads a command-preloaded Skill registry against current settings before its first runtime", async () => {
    const workdir = join(root, "preloaded-skills-project");
    const previous = join(root, "previous-skills");
    const next = join(root, "next-skills");
    const settings = join(workdir, ".ohbaby", "skills", "settings.json");
    await skill(previous, "previous-skill", "Previous configured directory");
    await skill(next, "next-skill", "Next configured directory");
    await json(settings, {
      directories: [{ path: previous, scope: "project" }],
    });
    const requests: InterfaceProviderRequest[] = [];
    const client = backend(workdir, requests);
    expect(
      JSON.stringify(await client.listCommands({ surface: "tui" })),
    ).toContain("previous-skill");
    await json(settings, { directories: [{ path: next, scope: "project" }] });
    const found = await searchSkills(client, requests, "preloaded-skills");
    expect(found).toContain("Next configured directory");
    expect(found).not.toContain("previous-skill");
  });
  it.each(["search", "env"] as const)(
    "refreshes process search cache after a %s edit before a new instance's first runtime",
    async (domain) => {
      const a = join(root, "search-initial-a");
      const b = join(root, "search-initial-b");
      await mkdir(a);
      await mkdir(b);
      vi.stubEnv("INITIAL_SEARCH_KEY", undefined);
      await mkdir(globalRoot, { recursive: true });
      await writeFile(
        join(globalRoot, ".env"),
        "INITIAL_SEARCH_KEY=initial-env-key\n",
      );
      const searchFile = join(globalRoot, "tools", "search.json");
      await json(searchFile, {
        apiKeyEnv: "INITIAL_SEARCH_KEY",
        baseUrl: "https://first.search.example",
      });
      const first = backend(a, []);
      expect(
        (
          await first.submitPromptAndWait("First instance", {
            sessionId: "first",
          })
        ).prompt.status,
      ).toBe("succeeded");
      expect(await getSearchConfig()).toMatchObject({
        apiKey: "initial-env-key",
        baseUrl: "https://first.search.example",
      });
      if (domain === "search")
        await json(searchFile, {
          apiKeyEnv: "INITIAL_SEARCH_KEY",
          baseUrl: "https://changed.search.example",
        });
      else
        await writeFile(
          join(globalRoot, ".env"),
          "INITIAL_SEARCH_KEY=changed-env-key\n",
        );
      const second = backend(b, []);
      expect(
        (
          await second.submitPromptAndWait("New instance", {
            sessionId: "second",
          })
        ).prompt.status,
      ).toBe("succeeded");
      expect(await getSearchConfig()).toMatchObject({
        apiKey: domain === "env" ? "changed-env-key" : "initial-env-key",
        baseUrl:
          domain === "search"
            ? "https://changed.search.example"
            : "https://first.search.example",
      });
    },
  );
  it("loads configured Skill directories into the model tool and refreshes real files before each round or explicit use", async () => {
    const workdir = join(root, "project");
    const extra = join(root, "extra-skills");
    await json(join(workdir, ".ohbaby", "skills", "settings.json"), {
      directories: [{ path: extra, scope: "project" }],
    });
    const firstFile = await skill(extra, "first-skill", "Initial description");
    const requests: InterfaceProviderRequest[] = [];
    const client = backend(workdir, requests);
    const prompt = (): Promise<string> =>
      searchSkills(client, requests, "settings");
    expect(await prompt()).toContain("Initial description");
    const initialRequest = requests.at(-1);
    await skill(extra, "first-skill", "Updated description", "Updated body");
    await skill(extra, "second-skill", "Newly added");
    const next = await prompt();
    expect(next).toContain("Updated description");
    expect(next).toContain("Newly added");
    expect(requests.at(-1)?.tools).toEqual(initialRequest?.tools);
    expect(
      requests.at(-1)?.messages.slice(0, initialRequest?.messages.length),
    ).toEqual(initialRequest?.messages);
    const loaded = await client.executeCommand({
      commandId: "skill.first-skill",
      path: ["first-skill"],
      argv: [],
      rawArgs: "",
      raw: "/first-skill",
      surface: "tui",
      clientInvocationId: "use-updated",
      sessionId: "settings",
    });
    expect(loaded.promptReceipt).toBeDefined();
    if (!loaded.promptReceipt) throw new Error("Expected queued Skill prompt");
    await client.waitForPrompt(loaded.promptReceipt.promptId);
    expect(JSON.stringify(requests.at(-1))).toContain("Updated body");
    await rm(dirname(firstFile), { recursive: true });
    const removed = await prompt();
    expect(removed).not.toContain("first-skill");
    await skill(
      extra,
      "explicit-skill",
      "Explicit newly added",
      "Explicit fresh body",
    );
    const explicit = await client.executeCommand({
      commandId: "skill.explicit-skill",
      path: ["explicit-skill"],
      argv: [],
      rawArgs: "",
      raw: "/explicit-skill",
      surface: "tui",
      clientInvocationId: "use-new",
      sessionId: "settings",
    });
    expect(explicit.promptReceipt).toBeDefined();
    if (!explicit.promptReceipt)
      throw new Error("Expected queued Skill prompt");
    await client.waitForPrompt(explicit.promptReceipt.promptId);
    expect(JSON.stringify(requests.at(-1))).toContain("Explicit fresh body");
  });
  it("loads separate project Agents for two instances and applies hand-edited Agent and search files with an injected client", async () => {
    const captured: Awaited<
      ReturnType<typeof compositionModule.createUiRuntimeComposition>
    >[] = [];
    const create = compositionModule.createUiRuntimeComposition;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      const runtime = await create(options);
      captured.push(runtime);
      return runtime;
    });
    const a = join(root, "a");
    const b = join(root, "b");
    const agents = (description: string): Record<string, unknown> => ({
      agents: {
        "project-agent": {
          name: "project-agent",
          mode: "subagent",
          description,
          prompt: description,
        },
      },
    });
    await json(
      join(a, ".ohbaby", "agents", "settings.json"),
      agents("Agent A"),
    );
    await json(
      join(b, ".ohbaby", "agents", "settings.json"),
      agents("Agent B"),
    );
    await json(join(globalRoot, "tools", "search.json"), {
      baseUrl: "https://old.search.example",
      defaults: { maxResults: 3 },
    });
    const one = backend(a, []);
    const two = backend(b, []);
    expect(
      (await one.submitPromptAndWait("Hello", { sessionId: "a" })).prompt,
    ).toMatchObject({ status: "succeeded" });
    expect(
      (await two.submitPromptAndWait("Hello", { sessionId: "b" })).prompt,
    ).toMatchObject({ status: "succeeded" });
    expect(captured[0].agentManager.get("project-agent")?.description).toBe(
      "Agent A",
    );
    expect(captured[1].agentManager.get("project-agent")?.description).toBe(
      "Agent B",
    );
    expect((await getSearchConfig()).baseUrl).toBe(
      "https://old.search.example",
    );
    await json(
      join(a, ".ohbaby", "agents", "settings.json"),
      agents("Agent A changed"),
    );
    await json(join(globalRoot, "tools", "search.json"), {
      baseUrl: "https://new.search.example",
      defaults: { maxResults: 8 },
    });
    await one.submitPromptAndWait("Next", { sessionId: "a" });
    expect((await getSearchConfig()).baseUrl).toBe(
      "https://new.search.example",
    );
    expect((await getSearchConfig()).defaults.maxResults).toBe(8);
    expect(captured).toHaveLength(3);
    expect(captured[2].agentManager.get("project-agent")?.description).toBe(
      "Agent A changed",
    );
  });
  it("preserves search settings when saving a key and applies a later global env edit with an injected client", async () => {
    const workdir = join(root, "search-project");
    await mkdir(workdir);
    vi.stubEnv("STAGE1_SEARCH_KEY", undefined);
    await json(join(globalRoot, "tools", "search.json"), {
      baseUrl: "https://custom.search.example",
      defaults: { maxResults: 9 },
    });
    const client = backend(workdir, []);
    await client.setSearchApiKey({
      apiKey: "initial-local-key",
      apiKeyEnv: "STAGE1_SEARCH_KEY",
    });
    expect(await getSearchConfig()).toMatchObject({
      apiKey: "initial-local-key",
      baseUrl: "https://custom.search.example",
      defaults: { maxResults: 9 },
    });
    await client.submitPromptAndWait("First", { sessionId: "search" });
    await writeFile(
      join(globalRoot, ".env"),
      "STAGE1_SEARCH_KEY=updated-local-key\n",
    );
    await client.submitPromptAndWait("Next", { sessionId: "search" });
    expect((await getSearchConfig()).apiKey).toBe("updated-local-key");
  });
  it("switches the configured model through the normal loader against a local fake upstream", async () => {
    const { createServer } = await import("node:http");
    const receivedModels: string[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on("end", () => {
        if (request.url?.includes("chat/completions")) {
          receivedModels.push(
            (JSON.parse(Buffer.concat(chunks).toString()) as { model: string })
              .model,
          );
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(
            [
              `data: ${JSON.stringify({ id: "local-response", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Done" }, finish_reason: null }] })}`,
              `data: ${JSON.stringify({ id: "local-response", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
              "data: [DONE]",
              "",
            ].join("\n\n"),
          );
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [] }));
        }
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected local TCP address");
    const workdir = join(root, "normal-model-project");
    await mkdir(workdir);
    const save = (model: string): Promise<void> =>
      json(join(globalRoot, "model.json"), {
        provider: "local",
        defaultModel: model,
        apiConfig: {
          baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
          interfaceProvider: "openai-compatible",
          promptCache: "disabled",
        },
        llmParams: {
          maxTokens: 128,
          temperature: 0,
          contextWindowTokens: 128000,
        },
        models: [
          {
            model,
            contextWindowTokens: 128000,
            reasoningCapabilities: {
              mode: "none",
              wire: "none",
              supportsDisabled: true,
            },
          },
        ],
      });
    try {
      await save("model-a");
      const client = createInProcessUiBackendClient({ workdir });
      clients.push(client);
      expect(
        (
          await client.submitPromptAndWait("First model", {
            sessionId: "normal",
          })
        ).prompt.status,
      ).toBe("succeeded");
      expect(receivedModels.length).toBeGreaterThan(0);
      expect(receivedModels.every((model) => model === "model-a")).toBe(true);
      const previousRequests = receivedModels.length;
      await save("model-b");
      expect(
        (
          await client.submitPromptAndWait("Second model", {
            sessionId: "normal",
          })
        ).prompt.status,
      ).toBe("succeeded");
      expect(receivedModels.slice(previousRequests)).toEqual(["model-b"]);
      await client.dispose();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });
  it.each([false, true])(
    "does not spin or lose a local release during wake rollback (deferred=%s)",
    async (duringRollback) => {
      const workdir = join(root, "busy-background-wake");
      await mkdir(workdir);
      const store = new InMemoryShellJobStore();
      const originalRelease = store.releaseUnstartedNoticeWake.bind(store);
      let resumeRollback!: () => void;
      const rollbackGate = new Promise<void>((resolve) => {
        resumeRollback = resolve;
      });
      const releaseClaim = vi
        .spyOn(store, "releaseUnstartedNoticeWake")
        .mockImplementation(async (...args) => {
          if (duringRollback) await rollbackGate;
          return originalRelease(...args);
        });
      let unblock!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const running = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let launched = false;
      const requests: InterfaceProviderRequest[] = [];
      const base = recordingClient(requests);
      const original = base.provider.streamResponse.bind(base.provider);
      const llm: LLMClientInstance = {
        ...base,
        provider: {
          ...base.provider,
          streamResponse(request) {
            if (request.purpose === "agent-step" && !launched) {
              launched = true;
              return Promise.resolve(
                // eslint-disable-next-line @typescript-eslint/require-await
                (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                  yield {
                    finishReason: "tool_calls",
                    toolCallDeltas: [
                      {
                        id: "wake-busy-call",
                        index: 0,
                        name: "bash",
                        argumentsDelta: JSON.stringify({
                          command: "sleep 0.7",
                          run_in_background: true,
                        }),
                      },
                    ],
                  };
                })(),
              );
            }
            if (
              request.purpose === "agent-step" &&
              JSON.stringify(request).includes("HOLD_OTHER_SESSION")
            ) {
              return Promise.resolve(
                (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                  entered();
                  await waiting;
                  yield { textDelta: "done", finishReason: "stop" };
                })(),
              );
            }
            return original(request);
          },
        },
      };
      const client = createInProcessUiBackendClient({
        workdir,
        llmClient: llm,
        shellJobStore: store,
      });
      clients.push(client);
      let other: Promise<unknown> | undefined;
      try {
        const b = await client.submitPromptAndWait("Start task", {
          initialPermission: { level: "full-access" },
          sessionId: "session-b",
        });
        expect(b.prompt.status).toBe("succeeded");
        other = client.submitPromptAndWait("HOLD_OTHER_SESSION", {
          sessionId: "session-a",
        });
        await running;
        await json(join(workdir, ".ohbaby", "agents", "settings.json"), {
          agents: {},
        });
        await vi.waitFor(
          () => {
            expect(releaseClaim).toHaveBeenCalled();
          },
          { timeout: 5000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(releaseClaim).toHaveBeenCalledTimes(1);
        const before = requests.length;
        unblock();
        await other;
        resumeRollback();
        await vi.waitFor(
          () => {
            expect(JSON.stringify(requests.slice(before))).toContain(
              "Status: completed",
            );
            expect(
              store.listByOwner("session-b", null)[0]?.noticeWakeRunId,
            ).toBeTypeOf("string");
          },
          { timeout: 5000 },
        );
        const wakeRunId = store.listByOwner("session-b", null)[0]
          ?.noticeWakeRunId;
        const resumed = await client.submitPromptAndWait(
          "Continue after settings change",
          { sessionId: "session-b" },
        );
        expect(resumed.prompt.status).toBe("succeeded");
        expect(JSON.stringify(requests.slice(before))).toContain(
          "Status: completed",
        );
        expect(store.listByOwner("session-b", null)[0]?.noticeState).toBe(
          "accepted",
        );
        expect(releaseClaim).toHaveBeenCalledTimes(1);
        expect(store.listByOwner("session-b", null)[0]?.noticeWakeRunId).toBe(
          wakeRunId,
        );
      } finally {
        unblock();
        resumeRollback();
        await other?.catch(() => undefined);
      }
    },
    15000,
  );
  it("continues using its live runtime after settings change while a real background shell runs", async () => {
    const workdir = join(root, "background-config-project");
    await mkdir(workdir);
    const llm = recordingClient([]);
    const original = llm.provider.streamResponse.bind(llm.provider);
    let launched = false;
    let enterOther!: () => void;
    let releaseOther!: () => void;
    const otherStarted = new Promise<void>((resolve) => {
      enterOther = resolve;
    });
    const otherGate = new Promise<void>((resolve) => {
      releaseOther = resolve;
    });
    const scripted: LLMClientInstance = {
      ...llm,
      provider: {
        ...llm.provider,
        streamResponse(request) {
          if (request.purpose === "agent-step" && !launched) {
            launched = true;
            return Promise.resolve(
              // eslint-disable-next-line @typescript-eslint/require-await
              (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                yield {
                  finishReason: "tool_calls",
                  toolCallDeltas: [
                    {
                      id: "background-config-call",
                      index: 0,
                      name: "bash",
                      argumentsDelta: JSON.stringify({
                        command: "sleep 30",
                        run_in_background: true,
                      }),
                    },
                  ],
                };
              })(),
            );
          }
          if (
            request.purpose === "agent-step" &&
            JSON.stringify(request).includes("HOLD_PINNED_SESSION")
          ) {
            return Promise.resolve(
              (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
                enterOther();
                await otherGate;
                yield { textDelta: "done", finishReason: "stop" };
              })(),
            );
          }
          return original(request);
        },
      },
    };
    const client = createInProcessUiBackendClient({
      workdir,
      llmClient: scripted,
    });
    clients.push(client);
    const first = await client.submitPromptAndWait("Start a background job", {
      initialPermission: { level: "full-access" },
      sessionId: "normal",
    });
    expect(first.prompt.status).toBe("succeeded");
    expect(
      (await client.listShellJobs({ rootSessionId: "normal" })).rows,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "running" })]),
    );
    const other = client.submitPromptAndWait("HOLD_PINNED_SESSION", {
      sessionId: "other-active",
    });
    await otherStarted;
    try {
      await json(join(workdir, ".ohbaby", "agents", "settings.json"), {
        agents: {},
      });
      const next = await Promise.race([
        client.submitPromptAndWait("Continue", {
          sessionId: "third-concurrent",
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            reject(new Error("prompt remained queued"));
          }, 5000),
        ),
      ]);
      expect(next.prompt.status).toBe("succeeded");
      expect(
        (await client.listShellJobs({ rootSessionId: "normal" })).rows,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "running" }),
        ]),
      );
    } finally {
      releaseOther();
      await other;
    }
  }, 15000);
  it("waits to apply settings while an injected client's current turn remains active", async () => {
    const workdir = join(root, "busy-project");
    await mkdir(workdir);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = createInProcessUiBackendClient({
      workdir,
      llmClient: recordingClient([], { entered, wait }),
    });
    clients.push(client);
    const events: UiEvent[] = [];
    client.subscribeEvents((event) => {
      events.push(event);
    });
    const other = await client.createSession();
    const old = client.submitPromptAndWait("Keep running", {
      sessionId: "busy",
    });
    try {
      await started;
      await json(join(workdir, ".ohbaby", "agents", "settings.json"), {
        agents: {},
      });
      await expect(
        client.compactSession({ sessionId: other.id, force: true }),
      ).rejects.toBeInstanceOf(RuntimeSwitchPendingError);
      expect(
        events.some(
          (event) =>
            event.type === "notice.emitted" &&
            event.notice.message.includes("Waiting to apply settings"),
        ),
      ).toBe(true);
      release();
      expect((await old).prompt.status).toBe("succeeded");
      expect(
        (await client.submitPromptAndWait("Next turn", { sessionId: "busy" }))
          .prompt.status,
      ).toBe("succeeded");
    } finally {
      release();
      await old;
    }
  });
  it("reconnects a real stdio MCP child on configuration changes, refreshes tools, and preserves it for model-only edits", async () => {
    const workdir = join(root, "stdio-project");
    await mkdir(workdir);
    const fixturePath = join(root, "local-mcp.mjs");
    const eventsPath = join(root, "stdio-events.jsonl");
    await writeFile(
      fixturePath,
      `
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [eventsPath, tool] = process.argv.slice(2);
      const record = (type) => appendFileSync(eventsPath, JSON.stringify({ type, tool, pid: process.pid }) + "\\n");
      record("start");
      process.on("exit", () => record("stop"));
      process.on("SIGTERM", () => process.exit(0));
      process.stdin.on("end", () => process.exit(0));
      const lines = createInterface({ input: process.stdin });
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined) return;
        let result;
        if (request.method === "initialize") result = {
          protocolVersion: request.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "local-stdio-fixture", version: "1.0.0" },
        };
        else if (request.method === "tools/list") result = { tools: [{ name: tool, description: "Local fixture tool", inputSchema: { type: "object", properties: {} } }] };
        else if (request.method === "tools/call") result = { content: [{ type: "text", text: tool }] };
        else if (request.method === "ping") result = {};
        else {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
          return;
        }
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
      });
    `,
    );
    interface ChildEvent {
      type: string;
      tool: string;
      pid: number;
    }
    const events = async (): Promise<ChildEvent[]> =>
      (await readFile(eventsPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ChildEvent);
    const saveMcp = (tool: string): Promise<void> =>
      json(join(globalRoot, "mcp", "settings.json"), {
        mcpServers: {
          local: {
            type: "stdio",
            command: process.execPath,
            args: [fixturePath, eventsPath, tool],
            protocol: "legacy",
          },
        },
      });
    const compositions: Awaited<
      ReturnType<typeof compositionModule.createUiRuntimeComposition>
    >[] = [];
    const createRuntime = compositionModule.createUiRuntimeComposition;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      const runtime = await createRuntime(options);
      compositions.push(runtime);
      return runtime;
    });
    await saveMcp("old_echo");
    const client = backend(workdir, []);
    expect(
      (
        await client.submitPromptAndWait("Initial tools", {
          sessionId: "stdio",
        })
      ).prompt.status,
    ).toBe("succeeded");
    const manager = McpManager.getInstance(workdir);
    expect(await manager.getStatus()).toEqual({
      local: { status: "connected", toolCount: 1 },
    });
    expect(
      (await compositions[0].listToolSummaries()).map((tool) => tool.name),
    ).toContain("mcp_s5_local_t9_old__echo");
    expect((await events()).map((event) => [event.type, event.tool])).toEqual([
      ["start", "old_echo"],
    ]);
    await saveMcp("new_echo");
    expect(
      (await events()).filter((event) => event.type === "start"),
    ).toHaveLength(1);
    expect(
      (
        await client.submitPromptAndWait("Updated tools", {
          sessionId: "stdio",
        })
      ).prompt.status,
    ).toBe("succeeded");
    const names = (await compositions[1].listToolSummaries()).map(
      (tool) => tool.name,
    );
    expect(names).toContain("mcp_s5_local_t9_new__echo");
    expect(names).not.toContain("mcp_s5_local_t9_old__echo");
    const restarted = await events();
    expect(
      restarted
        .filter((event) => event.type === "start")
        .map((event) => event.tool),
    ).toEqual(["old_echo", "new_echo"]);
    expect(
      new Set(
        restarted
          .filter((event) => event.type === "start")
          .map((event) => event.pid),
      ).size,
    ).toBe(2);
    expect(
      restarted
        .filter((event) => event.type === "stop")
        .map((event) => event.tool),
    ).toEqual(["old_echo"]);
    await json(join(globalRoot, "model.json"), {
      models: [],
    });
    expect(
      (
        await client.submitPromptAndWait("Model-only change", {
          sessionId: "stdio",
        })
      ).prompt.status,
    ).toBe("succeeded");
    expect(await events()).toEqual(restarted);
    await client.dispose();
    await manager.dispose();
    expect(
      (await events())
        .filter((event) => event.type === "stop")
        .map((event) => event.tool),
    ).toEqual(["old_echo", "new_echo"]);
  });
  it("reconnects MCP before the next admitted round and leaves MCP connected for a model-only edit", async () => {
    const workdir = join(root, "mcp-project");
    await mkdir(workdir);
    const connected: string[] = [];
    const disconnected: string[] = [];
    const manager = McpManager.getInstance(workdir, {
      createClient(name): McpClientLike {
        connected.push(name);
        return localMcp(name, () => {
          disconnected.push(name);
        });
      },
    });
    const config = (name: string): McpServersConfig => ({
      mcpServers: {
        [name]: {
          type: "stdio",
          command: "fake",
          args: [],
          enabled: true,
          trust: false,
          timeout: 5000,
        },
      },
    });
    await json(join(globalRoot, "mcp", "settings.json"), config("old"));
    let activeMcpSubscriptions = 0;
    const subscribeMcp = manager.onChange.bind(manager);
    vi.spyOn(manager, "onChange").mockImplementation((listener) => {
      activeMcpSubscriptions += 1;
      const unsubscribe = subscribeMcp(listener);
      return (): void => {
        activeMcpSubscriptions -= 1;
        unsubscribe();
      };
    });
    let activeSkillSubscriptions = 0;
    const sharedRegistries: unknown[] = [];
    const createRuntime = compositionModule.createUiRuntimeComposition;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      const registry = options.skillRegistry;
      if (!registry) throw new Error("Expected shared Skill registry");
      if (!sharedRegistries.includes(registry)) {
        const subscribeSkill = registry.onChange.bind(registry);
        vi.spyOn(registry, "onChange").mockImplementation((listener) => {
          activeSkillSubscriptions += 1;
          const unsubscribe = subscribeSkill(listener);
          return (): void => {
            activeSkillSubscriptions -= 1;
            unsubscribe();
          };
        });
      }
      sharedRegistries.push(registry);
      return createRuntime(options);
    });
    const requests: InterfaceProviderRequest[] = [];
    const client = backend(workdir, requests);
    await client.submitPromptAndWait("First", { sessionId: "mcp" });
    expect(await manager.getStatus()).toHaveProperty("old");
    await json(join(globalRoot, "mcp", "settings.json"), config("new"));
    expect(await manager.getStatus()).toHaveProperty("old");
    await client.submitPromptAndWait("Second", { sessionId: "mcp" });
    expect(await manager.getStatus()).toEqual({
      new: { status: "connected", toolCount: 1 },
    });
    expect(connected).toEqual(["old", "new"]);
    expect(disconnected).toEqual(["old"]);
    await json(join(globalRoot, "model.json"), {
      models: [],
    });
    await client.submitPromptAndWait("Third", { sessionId: "mcp" });
    expect(connected).toEqual(["old", "new"]);
    expect(disconnected).toEqual(["old"]);
    const replacementSkills = join(root, "replacement-skills");
    await skill(
      replacementSkills,
      "replacement-skill",
      "Changed configured directory",
    );
    await json(join(workdir, ".ohbaby", "skills", "settings.json"), {
      directories: [{ path: replacementSkills, scope: "project" }],
    });
    expect(await searchSkills(client, requests, "mcp")).toContain(
      "Changed configured directory",
    );
    expect(new Set(sharedRegistries).size).toBe(1);
    expect(sharedRegistries).toHaveLength(3);
    expect(activeMcpSubscriptions).toBe(1);
    expect(activeSkillSubscriptions).toBe(0);
    await client.dispose();
    expect(activeMcpSubscriptions).toBe(0);
    expect(activeSkillSubscriptions).toBe(0);
  });
  it("refreshes a status-preloaded MCP manager before the first prompt after a config edit", async () => {
    const workdir = join(root, "status-preloaded");
    await mkdir(workdir);
    const config = (name: string): McpServersConfig => ({
      mcpServers: {
        [name]: {
          type: "stdio",
          command: "fake",
          args: [],
          enabled: true,
          trust: false,
          timeout: 5000,
        },
      },
    });
    const file = join(globalRoot, "mcp", "settings.json");
    await json(file, config("old"));
    let disconnected = 0;
    McpManager.getInstance(workdir, {
      createClient: (name) => localMcp(name, () => disconnected++),
    });
    const compositions: Awaited<
      ReturnType<typeof compositionModule.createUiRuntimeComposition>
    >[] = [];
    const compose = compositionModule.createUiRuntimeComposition;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      const runtime = await compose(options);
      compositions.push(runtime);
      return runtime;
    });
    const client = backend(workdir, []);
    expect(
      (await client.getSettingsMcpStatus()).map((server) => server.name),
    ).toEqual(["old"]);
    await json(file, config("new"));
    // Reading initialized status must not reconnect or apply the saved file.
    expect(
      (await client.getSettingsMcpStatus()).map((server) => server.name),
    ).toEqual(["old"]);
    expect(disconnected).toBe(0);
    expect(
      (
        await client.submitPromptAndWait("First prompt", {
          sessionId: "pre-read",
        })
      ).prompt.status,
    ).toBe("succeeded");
    const names = (await compositions[0].listToolSummaries()).map(
      (tool) => tool.name,
    );
    expect(names).toContain("mcp_s3_new_t4_echo");
    expect(names).not.toContain("mcp_s3_old_t4_echo");
    expect(disconnected).toBe(1);
    expect(
      (await client.getSettingsMcpStatus()).map((server) => server.name),
    ).toEqual(["new"]);
    await client.submitPromptAndWait("Same config", { sessionId: "pre-read" });
    expect(disconnected).toBe(1);
  });
  it("keeps settings Skills and the live model catalog synchronized through the shared registry", async () => {
    const workdir = join(root, "settings-skills");
    const directory = join(workdir, ".ohbaby", "skills");
    const original = await skill(
      directory,
      "original-skill",
      "Original description",
    );
    const requests: InterfaceProviderRequest[] = [];
    const compose = compositionModule.createUiRuntimeComposition;
    let runtime: Awaited<ReturnType<typeof compose>> | undefined;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      runtime = await compose(options);
      return runtime;
    });
    const client = backend(workdir, requests);
    await client.submitPromptAndWait("Initial", { sessionId: "skills-read" });
    const activeRuntime = runtime;
    if (!activeRuntime) throw new Error("Runtime was not created");
    expect(
      (await client.getSettingsSkills()).map((entry) => entry.name),
    ).toEqual(["original-skill"]);
    await skill(directory, "new-skill", "New description");
    await skill(directory, "original-skill", "Changed description");
    expect(
      (await client.getSettingsSkills()).map((entry) => entry.description),
    ).toEqual(["New description", "Changed description"]);
    const definitions = await activeRuntime.listToolSummaries();
    expect(JSON.stringify(definitions)).not.toContain("Changed description");
    const found = await searchSkills(client, requests, "skills-read");
    expect(found).toContain("Changed description");
    expect(found).toContain("New description");
    await rm(dirname(original), { recursive: true });
    expect(
      (await client.getSettingsSkills()).map((entry) => entry.name),
    ).toEqual(["new-skill"]);
    expect(await activeRuntime.listToolSummaries()).toEqual(definitions);
    const afterRemoval = await searchSkills(client, requests, "skills-read");
    expect(afterRemoval).not.toContain("original-skill");
  });

  it("rechecks availability when a skill is removed after discovery", async () => {
    const workdir = join(root, "removed-between-search-and-load");
    const directory = join(workdir, ".ohbaby", "skills");
    const original = await skill(directory, "review-skill", "Review changes");
    const requests: InterfaceProviderRequest[] = [];
    const compose = compositionModule.createUiRuntimeComposition;
    let runtime: Awaited<ReturnType<typeof compose>> | undefined;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      runtime = await compose(options);
      return runtime;
    });
    const client = backend(workdir, requests);
    expect(await searchSkills(client, requests, "removal")).toContain(
      "review-skill",
    );
    await rm(dirname(original), { recursive: true });
    if (!runtime) throw new Error("Expected skill runtime");
    const loaded = await runtime.toolScheduler.execute({
      agentName: "build",
      sessionId: "removal",
      messageId: "m",
      callId: "load",
      toolName: "skill",
      params: { name: "review-skill" },
    });
    expect(loaded.status).toBe("error");
    expect(loaded.error?.message).toContain("not found");
  });

  it("does not reparse unchanged Skill frontmatter on repeated settings reads", async () => {
    const workdir = join(root, "unchanged-settings-skills");
    await skill(
      join(workdir, ".ohbaby", "skills"),
      "cached-skill",
      "Cached description",
    );
    const scan = vi.spyOn(SkillLoader.prototype, "scan");
    const client = backend(workdir, []);
    expect(
      (await client.getSettingsSkills()).map((entry) => entry.name),
    ).toEqual(["cached-skill"]);
    const count = scan.mock.calls.length;
    expect(count).toBe(1);
    expect(
      (await client.getSettingsSkills()).map((entry) => entry.name),
    ).toEqual(["cached-skill"]);
    expect(scan.mock.calls.length).toBe(count);
  });

  describe("MCP connections stay outside the shared settings lock", () => {
    function hangingMcp(
      name: string,
      release: Promise<void>,
      connected: () => void,
    ): McpClientLike {
      return {
        ...localMcp(name, () => undefined),
        connect: (): Promise<void> => {
          connected();
          return release;
        },
      };
    }
    async function lockIsFree(): Promise<boolean> {
      const result = await Promise.race([
        coordinateModelConfig(undefined, () => Promise.resolve("free")),
        new Promise<string>((resolve) =>
          setTimeout(() => {
            resolve("blocked");
          }, 1000),
        ),
      ]);
      return result === "free";
    }
    async function hangingProject(name: string): Promise<{
      workdir: string;
      release: () => void;
      entered: Promise<void>;
    }> {
      const workdir = join(root, name);
      await mkdir(workdir);
      await json(join(workdir, ".ohbaby", "mcp", "settings.json"), {
        mcpServers: {
          slow: {
            type: "stdio",
            command: "fake",
            args: [],
            enabled: true,
            trust: false,
            timeout: 5000,
          },
        },
      });
      let connected!: () => void;
      const entered = new Promise<void>((resolve) => {
        connected = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      McpManager.getInstance(workdir, {
        createClient: (serverName): McpClientLike =>
          hangingMcp(serverName, gate, connected),
      });
      return { workdir, release, entered };
    }

    it("reads MCP status without holding the settings lock while a server connects", async () => {
      const { workdir, release, entered } = await hangingProject("slow-status");
      const client = backend(workdir, []);
      const status = client.getSettingsMcpStatus();
      try {
        await entered;
        expect(await lockIsFree()).toBe(true);
      } finally {
        release();
      }
      expect((await status).map((server) => server.name)).toEqual(["slow"]);
    });

    it("admits another project's round while one project's runtime is connecting MCP", async () => {
      const { workdir, release, entered } =
        await hangingProject("slow-runtime");
      const other = join(root, "fast-runtime");
      await mkdir(other);
      const slow = backend(workdir, []);
      const fast = backend(other, []);
      const pending = slow.submitPromptAndWait("Slow", { sessionId: "slow" });
      try {
        await entered;
        expect(await lockIsFree()).toBe(true);
        const result = await Promise.race([
          fast.submitPromptAndWait("Fast", { sessionId: "fast" }),
          new Promise<undefined>((resolve) =>
            setTimeout(() => {
              resolve(undefined);
            }, 5000),
          ),
        ]);
        expect(result?.prompt.status).toBe("succeeded");
      } finally {
        release();
      }
      expect((await pending).prompt.status).toBe("succeeded");
    });

    it("reconnects MCP without holding the settings lock while a server connects", async () => {
      const workdir = join(root, "slow-reconnect");
      await mkdir(workdir);
      const file = join(workdir, ".ohbaby", "mcp", "settings.json");
      await json(file, { mcpServers: {} });
      let connected!: () => void;
      const entered = new Promise<void>((resolve) => {
        connected = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      McpManager.getInstance(workdir, {
        createClient: (serverName): McpClientLike =>
          hangingMcp(serverName, gate, connected),
      });
      const client = backend(workdir, []);
      await client.submitPromptAndWait("Warm up", { sessionId: "warm" });
      await json(file, {
        mcpServers: {
          slow: {
            type: "stdio",
            command: "fake",
            args: [],
            enabled: true,
            trust: false,
            timeout: 5000,
          },
        },
      });
      const reconnect = client.reconnectSettingsMcp();
      try {
        await entered;
        expect(await lockIsFree()).toBe(true);
      } finally {
        release();
      }
      expect((await reconnect).map((server) => server.name)).toEqual(["slow"]);
    });
  });
  it("does not mark an old status initialization as the configuration of a newer first prompt", async () => {
    const workdir = join(root, "status-prompt-race");
    await mkdir(workdir);
    const file = join(workdir, ".ohbaby", "mcp", "settings.json");
    const config = (name: string): McpServersConfig => ({
      mcpServers: {
        [name]: {
          type: "stdio",
          command: "fake",
          args: [],
          enabled: true,
          trust: false,
          timeout: 5000,
        },
      },
    });
    await json(file, config("old"));
    let connected!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = McpManager.getInstance(workdir, {
      createClient: (name): McpClientLike => ({
        ...localMcp(name, () => undefined),
        connect: async (): Promise<void> => {
          if (name === "old") {
            connected();
            await gate;
          }
        },
      }),
    });
    const requests: InterfaceProviderRequest[] = [];
    const client = backend(workdir, requests);
    const status = client.getSettingsMcpStatus();
    await entered;
    await json(file, config("new"));
    let runtimeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      runtimeStarted = resolve;
    });
    const reload = manager.reload.bind(manager);
    vi.spyOn(manager, "reload").mockImplementation(async () => {
      runtimeStarted();
      await reload();
    });
    const compositions: Awaited<
      ReturnType<typeof compositionModule.createUiRuntimeComposition>
    >[] = [];
    const compose = compositionModule.createUiRuntimeComposition;
    vi.spyOn(
      compositionModule,
      "createUiRuntimeComposition",
    ).mockImplementation(async (options) => {
      runtimeStarted();
      const runtime = await compose(options);
      compositions.push(runtime);
      return runtime;
    });
    const prompt = client.submitPromptAndWait("First", { sessionId: "first" });
    try {
      await started;
    } finally {
      release();
    }
    await status;
    expect((await prompt).prompt.status).toBe("succeeded");
    expect(
      (await client.submitPromptAndWait("Next", { sessionId: "next" })).prompt
        .status,
    ).toBe("succeeded");
    for (const runtime of compositions) {
      const names = (await runtime.listToolSummaries()).map(
        (tool) => tool.name,
      );
      expect(names).toContain("mcp_s3_new_t4_echo");
      expect(names).not.toContain("mcp_s3_old_t4_echo");
    }
    expect(compositions).toHaveLength(1);
    expect(requests).toHaveLength(2);
  });
});
