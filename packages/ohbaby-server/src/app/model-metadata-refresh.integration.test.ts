import { createBus } from "../../../ohbaby-agent/src/bus/index.js";
import {
  createInMemoryMessageStore,
  createMessageManager,
} from "../../../ohbaby-agent/src/core/message/index.js";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  modelProfileRouteKey,
  type InterfaceProviderRequest,
  type InterfaceProviderStreamEvent,
  type LLMConfig,
  type LLMClientInstance,
} from "ohbaby-llm";
import {
  createInProcessUiBackendClient,
  readModelSettings,
  refreshStaleModelMetadata,
} from "ohbaby-agent";
import type { UiEvent, UiSettingsModelsResponse } from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createDaemonHttpServer,
  type DaemonHttpServerHandle,
} from "../runtime/daemon/server.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let root: string;
let path: string;
let daemon: DaemonHttpServerHandle | undefined;
let shutdown: AbortController;
const clients = new Map<string, ReturnType<typeof backend>>();
const messages = new Map<string, ReturnType<typeof createMessageManager>>();
const streams: AbortController[] = [];
let notificationBlock: Promise<void> | undefined;
let active: ReturnType<typeof backend>;
const listeners = new Map<string, UiEvent[]>();
const turns: { request: InterfaceProviderRequest; config: LLMConfig }[] = [];
const network = globalThis.fetch;
const catalog = vi.fn<typeof fetch>();
let holdTurn: (() => Promise<void>) | undefined;

interface FixtureProfile {
  id: string;
  provider: string;
  model: string;
  baseUrl: string;
  interfaceProvider: "openai-compatible";
  detectedContextWindowTokens: number;
  detectedRouteKey: string;
  maxOutputTokens?: number;
  contextWindowTokens?: number;
}
function profile(
  id: string,
  options: { maxOutputTokens?: number; contextWindowTokens?: number } = {},
): FixtureProfile {
  const entry = {
    id,
    provider: "fixture",
    model: id,
    baseUrl: "https://metadata.invalid/v1",
    interfaceProvider: "openai-compatible" as const,
    detectedContextWindowTokens: 1_048_576,
    ...options,
  };
  return {
    ...entry,
    detectedRouteKey: modelProfileRouteKey(entry, entry.provider),
  };
}

function reply(...ids: string[]): Response {
  return Response.json({
    data: ids.map((id) => ({
      id,
      context_length: 32_768,
      max_output_tokens: 2048,
      reasoning: false,
    })),
  });
}

async function seed(
  models = [profile("default"), profile("selected")],
  activeProfileId?: string,
  subagentId?: string,
): Promise<void> {
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 2,
      models,
      activeProfileId,
      subagentModel: subagentId ? { entryId: subagentId } : undefined,
    }),
  );
}

function createFixtureClient(config: LLMConfig): Promise<LLMClientInstance> {
  return Promise.resolve({
    config,
    provider: {
      id: "fixture",
      kind: config.interfaceProvider,
      client: {},
      isAbortError: () => false,
      async streamResponse(
        request,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (request.purpose === "agent-step") {
          turns.push({ request, config });
          await holdTurn?.();
        }
        return (async function* (): AsyncGenerator<InterfaceProviderStreamEvent> {
          yield await Promise.resolve({
            textDelta: "Done",
            finishReason: "stop",
          });
        })();
      },
    },
  });
}

function backend(
  directory: string,
  enable = false,
): ReturnType<typeof createInProcessUiBackendClient> {
  const bus = createBus();
  const messageManager = createMessageManager({
    bus,
    store: createInMemoryMessageStore(),
  });
  messages.set(directory, messageManager);
  const client = createInProcessUiBackendClient({
    bus,
    messageManager,
    workdir: directory,
    projectDirectory: directory,
    ...(enable
      ? {
          silentModelMetadataRefresh: {
            signal: shutdown.signal,
            onChange: async (): Promise<void> => {
              await daemon?.notifySettingsChanged(["model"]);
              await notificationBlock;
            },
          },
        }
      : {}),
    createLLMClient: createFixtureClient,
  });
  const events: UiEvent[] = [];
  client.subscribeEvents((event) => events.push(event));
  listeners.set(directory, events);
  clients.set(directory, client);
  return client;
}

async function observeEvents(
  directory: string,
  clientId: string,
  sessionId: string,
): Promise<() => string> {
  if (!daemon) throw new Error("Missing server");
  const headers = {
    Authorization: "Bearer fixture-token",
    "x-ohbaby-directory": directory,
    "content-type": "application/json",
  };
  const registered = await fetch(`${daemon.url}/v1/clients`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      clientId,
      startupIntent: { resumeSessionId: sessionId },
    }),
  });
  expect(registered.status).toBe(200);
  const abort = new AbortController();
  streams.push(abort);
  const response = await fetch(`${daemon.url}/v1/events`, {
    headers: { ...headers, "x-ohbaby-client-id": clientId },
    signal: abort.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No SSE response body");
  let body = "";
  const decoder = new TextDecoder();
  const collect = async (): Promise<void> => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      body += decoder.decode(chunk.value as Uint8Array, { stream: true });
    }
  };
  void collect().catch(() => undefined);
  return () => body;
}

async function start(enabled = true, scoped = true): Promise<void> {
  active = backend(join(root, "a"), enabled);
  daemon = createDaemonHttpServer({
    backend: active,
    port: 0,
    authToken: "fixture-token",
    ...(enabled
      ? {
          enableSilentModelMetadataRefresh: true,
          modelMetadataRefreshController: shutdown,
        }
      : {}),
    ...(scoped
      ? {
          scopeRoot: join(root, "a"),
          createWorkspaceBackend: (
            directory: string,
          ): ReturnType<typeof backend> => backend(directory, enabled),
        }
      : {}),
  });
  await daemon.start();
}

function get(): Promise<Response> {
  if (!daemon) throw new Error("Missing server");
  return fetch(`${daemon.url}/v1/settings/models`, {
    headers: { Authorization: "Bearer fixture-token" },
  });
}

async function go(
  sessionId = "session",
  options: { modelEntryId?: string } = {},
): ReturnType<typeof active.submitPromptAndWait> {
  return active.submitPromptAndWait("Reply briefly.", {
    sessionId,
    ...options,
  });
}

beforeEach(async () => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), "metadata-refresh-daemon-")),
  );
  path = join(root, "model.json");
  await mkdir(join(root, "a"));
  await mkdir(join(root, "b"));
  vi.stubEnv("OHBABY_HOME", root);
  catalog.mockReset();
  vi.stubGlobal(
    "fetch",
    (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      typeof url === "string" && url.startsWith("https://metadata.invalid/")
        ? catalog(url, init)
        : network(url, init),
  );
  shutdown = new AbortController();
  holdTurn = undefined;
  notificationBlock = undefined;
  await seed();
});

afterEach(async () => {
  shutdown.abort();
  for (const stream of streams.splice(0)) stream.abort();
  await daemon?.stop();
  daemon = undefined;
  listeners.clear();
  clients.clear();
  messages.clear();
  turns.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

it("T8/T8b returns cached settings immediately for two GETs, joins a concurrent turn and avoids a refresh loop", async () => {
  await start();
  const response = deferred<Response>();
  catalog.mockReturnValue(response.promise);
  const results = await Promise.all([get(), get()]);
  for (const result of results) {
    expect(result.status).toBe(200);
    const body = (await result.json()) as UiSettingsModelsResponse;
    expect(body.models[1]?.detectedContextWindowTokens).toBe(1_048_576);
    expect(body.models[1]?.contextDiscovery.status).not.toBe("detecting");
  }
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  const running = go("non-default", { modelEntryId: "selected" });
  expect(turns).toHaveLength(0);
  response.resolve(reply("selected"));
  expect((await running).prompt.status).toBe("succeeded");
  expect(turns[0]).toMatchObject({
    config: { model: "selected", contextWindowTokens: 32_768 },
    request: { maxTokens: 2048 },
  });
  await vi.waitFor(() => {
    expect(
      listeners
        .get(join(root, "a"))
        ?.filter(({ type }) => type === "model.invalidated"),
    ).toHaveLength(1);
  });
  const reloaded = (await (await get()).json()) as UiSettingsModelsResponse;
  expect(reloaded.models[1]?.detectedContextWindowTokens).toBe(32_768);
  await refreshStaleModelMetadata();
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("T9 does not rewrite or notify when the catalog is unchanged", async () => {
  await start();
  catalog.mockImplementation(() =>
    Promise.resolve(
      Response.json({
        data: ["default", "selected"].map((id) => ({
          id,
          max_model_len: 1_048_576,
        })),
      }),
    ),
  );
  const old = await readFile(path, "utf8");
  expect((await get()).status).toBe(200);
  await refreshStaleModelMetadata();
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(await readFile(path, "utf8")).toBe(old);
  expect(
    listeners
      .get(join(root, "a"))
      ?.filter(({ type }) => type === "model.invalidated"),
  ).toHaveLength(0);
});

it("T10 refreshes a saved non-default session choice before freezing the next turn", async () => {
  await seed([profile("default"), profile("selected")], "default");
  catalog.mockImplementation(() => Promise.resolve(reply("default")));
  await start();
  expect((await go("pick")).prompt.status).toBe("succeeded");
  expect(turns[0]?.config.model).toBe("default");
  await active.updateSessionModel({
    sessionId: "pick",
    modelEntryId: "selected",
  });

  const block = deferred<undefined>();
  notificationBlock = block.promise;
  catalog.mockImplementation(() => Promise.resolve(reply("selected")));
  await go("pick");
  block.resolve(undefined);
  expect(catalog).toHaveBeenCalledTimes(2);
  expect(turns[1]).toMatchObject({
    config: { model: "selected", contextWindowTokens: 32_768 },
    request: { maxTokens: 2048 },
  });
});

it("T11 lets a slow refresh warm the next turn without changing the running snapshot", async () => {
  await start();
  const response = deferred<Response>();
  const turn = deferred<undefined>();
  const firstTurnStarted = deferred<undefined>();
  holdTurn = (): Promise<void> => {
    firstTurnStarted.resolve(undefined);
    return turn.promise;
  };
  catalog.mockReturnValue(response.promise);
  const running = go("slow", { modelEntryId: "selected" });
  await firstTurnStarted.promise;
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(turns[0]?.config.contextWindowTokens).toBe(1_048_576);
  response.resolve(reply("selected"));
  await refreshStaleModelMetadata({ entryIds: ["selected"] });
  expect(turns[0]?.config.contextWindowTokens).toBe(1_048_576);
  turn.resolve(undefined);
  expect((await running).prompt.status).toBe("succeeded");
  expect((await go("slow", { modelEntryId: "selected" })).prompt.status).toBe(
    "succeeded",
  );
  expect(turns[1]?.config.contextWindowTokens).toBe(32_768);
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("T11 releases Stop while a shared refresh is pending", async () => {
  await start();
  const response = deferred<Response>();
  catalog.mockReturnValue(response.promise);
  const receipt = await active.submitPromptAccepted("Reply briefly.", {
    sessionId: "stopped",
    modelEntryId: "selected",
  });
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  expect(
    await active.cancelQueuedPrompt({ promptId: receipt.promptId }),
  ).toMatchObject({ status: "cancelled" });
  expect((await active.waitForPrompt(receipt.promptId)).prompt.status).toBe(
    "cancelled",
  );
  expect(turns).toHaveLength(0);
  expect(catalog.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  response.resolve(reply("selected"));
  await refreshStaleModelMetadata({ entryIds: ["selected"] });
  expect(
    (await readModelSettings()).models[1]?.detectedContextWindowTokens,
  ).toBe(32_768);
  expect(turns).toHaveLength(0);
  expect(
    listeners
      .get(join(root, "a"))
      ?.some(
        (event) =>
          event.type === "notice.emitted" &&
          event.notice.key === "runtime:model:stopped",
      ),
  ).toBe(false);
});

it("T11b does not queue a catalog request for read-only usage or manual compaction", async () => {
  await start();
  catalog.mockImplementation(() => Promise.resolve(reply("selected")));
  await go("read", { modelEntryId: "selected" });
  expect(catalog).toHaveBeenCalledTimes(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
  const messageManager = messages.get(join(root, "a"));
  if (!messageManager) throw new Error("Expected the workspace message store");
  for (let turn = 0; turn < 6; turn++) {
    for (const role of ["user", "assistant"] as const) {
      const message = await messageManager.createMessage({
        sessionId: "read",
        agent: "primary",
        role,
      });
      await messageManager.appendPart(message.id, {
        type: "text",
        text: `Turn ${String(turn)} ${role}: ${"word".repeat(2500)}`,
      });
    }
  }
  expect(
    await active.getContextWindowUsage({ sessionId: "read" }),
  ).toMatchObject({ contextWindowTokens: 32_768 });
  expect(await active.compactSession({ sessionId: "read" })).toMatchObject({
    status: "compacted",
  });
  expect(catalog).toHaveBeenCalledTimes(1);
});

it("T13 starts only active and independent subagent metadata, and broadcasts to loaded workspaces", async () => {
  await seed(
    [profile("default"), profile("selected"), profile("unselected")],
    "default",
    "selected",
  );
  const response = deferred<Response>();
  catalog.mockReturnValue(response.promise);
  await start();
  await daemon?.loadWorkspaceScopes?.([join(root, "b")]);
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  const a = join(root, "a");
  const b = join(root, "b");
  const backendB = clients.get(b);
  if (!backendB) throw new Error("Expected the second workspace backend");
  const sessionA = "idle-a";
  const sessionB = "idle-b";
  const [turnA, turnB] = await Promise.all([
    go(sessionA),
    backendB.submitPromptAndWait("Reply briefly.", { sessionId: sessionB }),
  ]);
  expect(turnA.prompt.status).toBe("succeeded");
  expect(turnB.prompt.status).toBe("succeeded");
  const streamA = await observeEvents(a, "metadata-a", sessionA);
  const streamB = await observeEvents(b, "metadata-b", sessionB);
  response.resolve(reply("default", "selected", "unselected"));
  await vi.waitFor(async () => {
    const models = (await readModelSettings()).models;
    expect(models.map((entry) => entry.detectedMaxOutputTokens)).toEqual([
      2048,
      2048,
      undefined,
    ]);
    for (const directory of ["a", "b"])
      expect(
        listeners
          .get(join(root, directory))
          ?.some(({ type }) => type === "model.invalidated"),
      ).toBe(true);
  });
  await vi.waitFor(() => {
    for (const [stream, sessionId] of [
      [streamA, sessionA],
      [streamB, sessionB],
    ] as const) {
      const updates = stream()
        .split("\n")
        .filter((line) => line.startsWith("data: "));
      expect(
        updates.some(
          (line) =>
            line.includes('"type":"context.window.updated"') &&
            line.includes(`"sessionId":"${sessionId}"`) &&
            line.includes('"contextWindowTokens":32768'),
        ),
      ).toBe(true);
    }
  });
});

it("T13/T13b leaves single-workspace settings at 404 and aborts a startup fetch on stop", async () => {
  await seed([profile("default")], "default");
  const result = deferred<Response>();
  catalog.mockReturnValue(result.promise);
  const original = await readFile(path, "utf8");
  await start(true, false);
  expect((await get()).status).toBe(404);
  await vi.waitFor(() => {
    expect(catalog).toHaveBeenCalledTimes(1);
  });
  await daemon?.stop();
  expect(catalog.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  result.resolve(reply("default"));
  expect(await readFile(path, "utf8")).toBe(original);
});

it("T13 sends a successful single-workspace refresh to its sole backend", async () => {
  await seed([profile("default")], "default");
  catalog.mockImplementation(() => Promise.resolve(reply("default")));
  await start(true, false);
  expect((await get()).status).toBe(404);
  await vi.waitFor(() => {
    expect(
      listeners
        .get(join(root, "a"))
        ?.filter(({ type }) => type === "model.invalidated"),
    ).toHaveLength(1);
  });
  expect((await readModelSettings()).models[0].detectedMaxOutputTokens).toBe(
    2048,
  );
});

it("T13b default daemon is offline even with a configured active model and a settings GET", async () => {
  await seed([profile("default")], "default");
  await start(false);
  expect((await get()).status).toBe(200);
  expect((await go()).prompt.status).toBe("succeeded");
  expect(catalog).not.toHaveBeenCalled();
});

it("T13b leaves injected clients alone even when the refresh option is supplied", async () => {
  await seed([profile("default")], "default");
  const llmClient = await createFixtureClient({
    provider: "fixture",
    model: "fixed",
    apiKey: "fixture",
    promptCache: "auto",
    baseUrl: "https://metadata.invalid/v1",
    interfaceProvider: "openai-compatible",
    maxTokens: 128,
    modelProfiles: [{ model: "fixed", contextWindowTokens: 65_536 }],
  });
  const client = createInProcessUiBackendClient({
    llmClient,
    workdir: join(root, "a"),
    silentModelMetadataRefresh: { signal: shutdown.signal },
  });
  try {
    expect(
      (
        await client.submitPromptAndWait("Reply briefly.", {
          sessionId: "injected",
        })
      ).prompt.status,
    ).toBe("succeeded");
    expect(turns[0]?.config.model).toBe("fixed");
    expect(catalog).not.toHaveBeenCalled();
  } finally {
    await client.dispose();
  }
});

it.each([true, false])(
  "T14/T14b preserves user limits when a smaller detected window is written (manual context=%s)",
  async (manual) => {
    await seed([
      profile(
        "selected",
        manual ? { contextWindowTokens: 65_536 } : { maxOutputTokens: 131_072 },
      ),
    ]);
    await start();
    catalog.mockImplementation(() => Promise.resolve(reply("selected")));
    if (manual) {
      expect(
        (await go("manual", { modelEntryId: "selected" })).prompt.status,
      ).toBe("succeeded");
      expect(turns[0]?.config.contextWindowTokens).toBe(65_536);
    } else {
      expect(
        (await go("manual", { modelEntryId: "selected" })).prompt,
      ).toMatchObject({
        status: "failed",
        error: { code: "MODEL_TOKEN_LIMITS_INCOMPATIBLE" },
      });
      expect(turns).toHaveLength(0);
    }
    const model = (await readModelSettings()).models[0];
    expect(model.detectedContextWindowTokens).toBe(32_768);
    if (!manual) {
      expect(model.maxOutputTokens).toBe(131_072);
      expect(model.tokenBudgetIssue).toBeDefined();
    }
  },
);
