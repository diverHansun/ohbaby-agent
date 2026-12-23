import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInProcessUiBackendClient } from "ohbaby-agent";
import {
  SESSION_OCCUPIED_ERROR_CODE,
  SESSION_OCCUPIED_MESSAGE,
  type UiBackendClient,
  type UiEvent,
  type UiPermissionEvent,
} from "ohbaby-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDaemonServerApp,
  type DaemonServerAppHandle,
} from "../app/create-app.js";
import { createRemoteUiBackendClient } from "../protocols/jsonrpc/client.js";

const TOKEN = "ownership-token";
const RETENTION_MS = 150;
const occupied = {
  code: SESSION_OCCUPIED_ERROR_CODE,
  message: SESSION_OCCUPIED_MESSAGE,
};
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Daemon {
  readonly app: DaemonServerAppHandle;
  readonly backend: ReturnType<typeof createInProcessUiBackendClient>;
  /** Completes the oldest model reply that is still open. */
  readonly finishTurn: () => Promise<void>;
  readonly modelCalls: () => number;
}

/** A real in-process backend whose model replies only when the test says so. */
async function daemon(
  options: { readonly askApproval?: boolean } = {},
): Promise<Daemon> {
  const directory = await mkdtemp(path.join(tmpdir(), "session-ownership-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  await writeFile(path.join(directory, ".env"), "TEST_ONLY_VALUE=fixture\n");
  const open: (() => void)[] = [];
  let calls = 0;
  const at = "2026-12-23T00:00:00Z";
  async function* reply(
    call: number,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<
    | { finishReason: "stop"; textDelta: string }
    | {
        finishReason: "tool_calls";
        toolCallDeltas: {
          index: number;
          id: string;
          name: string;
          argumentsDelta: string;
        }[];
      },
    void,
    unknown
  > {
    if (options.askApproval && call === 1) {
      yield await Promise.resolve({
        finishReason: "tool_calls" as const,
        toolCallDeltas: [
          {
            index: 0,
            id: "call",
            name: "bash",
            argumentsDelta: JSON.stringify({ command: "cat .env" }),
          },
        ],
      });
      return;
    }
    await new Promise<void>((resolve) => {
      open.push(resolve);
      signal?.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });
    yield { finishReason: "stop" as const, textDelta: "done" };
  }
  const backend = createInProcessUiBackendClient({
    workdir: directory,
    projectDirectory: directory,
    initialSnapshot: {
      activeSessionId: "root",
      sessions: ["root", "other"].map((id) => ({
        id,
        title: id,
        createdAt: at,
        updatedAt: at,
        workingDirectory: directory,
        messages: [],
      })),
      runs: [],
      permissions: [],
      status: { kind: "idle" },
    },
    llmClient: {
      config: {
        apiKeyEnv: "TEST_KEY",
        baseUrl: "http://127.0.0.1:1",
        interfaceProvider: "openai-compatible",
        maxTokens: 100,
        model: "fake-model",
        provider: "openai",
        temperature: 0,
      },
      provider: {
        client: {},
        id: "fake",
        kind: "openai-compatible",
        isAbortError: () => false,
        streamResponse(request) {
          calls += 1;
          const { signal } = request as { signal?: AbortSignal };
          return Promise.resolve(reply(calls, signal));
        },
      },
    },
  });
  cleanups.push(() => {
    for (const finish of open.splice(0)) finish();
    return backend.dispose();
  });
  const app = createDaemonServerApp({
    backend,
    authToken: TOKEN,
    clientDisconnectRetentionMs: RETENTION_MS,
  });
  await app.start();
  cleanups.push(() => app.dispose());
  return {
    app,
    backend,
    modelCalls: () => calls,
    async finishTurn(): Promise<void> {
      await vi.waitUntil(() => open.length > 0);
      open.shift()?.();
    },
  };
}

interface Tui {
  readonly client: ReturnType<typeof createRemoteUiBackendClient>;
  readonly permissions: UiPermissionEvent[];
  occupied(): boolean | undefined;
  /** Drops the connection the way a lost network does: nothing is announced. */
  drop(): void;
  restore(): void;
}

/** A remote TUI: authenticated RPC and SSE, wired to the app without a socket. */
async function openTui(
  app: DaemonServerAppHandle,
  clientId: string,
  sessionId = "root",
): Promise<Tui> {
  let online = true;
  let cutStream: (() => void) | undefined;
  const client = createRemoteUiBackendClient({
    port: 1,
    authToken: TOKEN,
    clientId,
    tui: { version: "test", onDisconnect: () => undefined },
    startupIntent: { resumeSessionId: sessionId },
    fetch: async (input, init) => {
      if (!online) throw new Error("offline");
      const url = new URL(input instanceof Request ? input.url : input);
      const response = await app.app.request(
        `${url.pathname}${url.search}`,
        init,
      );
      if (url.pathname !== "/api/events" || !response.body) return response;
      const reader: ReadableStreamDefaultReader<Uint8Array> =
        response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        start(controller): void {
          cutStream = (): void => {
            void reader.cancel();
            controller.error(new Error("offline"));
          };
        },
        async pull(controller): Promise<void> {
          const { done, value } = await reader.read();
          if (value) controller.enqueue(value);
          else if (done && online) controller.close();
        },
        cancel: (): Promise<void> => reader.cancel(),
      });
      return new Response(body, {
        headers: response.headers,
        status: response.status,
      });
    },
  });
  const events: UiEvent[] = [];
  const permissions: UiPermissionEvent[] = [];
  client.subscribeEvents((event) => events.push(event));
  client.subscribePermissionEvents((event) => permissions.push(event));
  cleanups.push(() => client.dispose());
  const latest = (): boolean | undefined =>
    events
      .filter((event) => event.type === "session.occupancy.updated")
      .filter((event) => event.sessionId === sessionId)
      .at(-1)?.occupied;
  await vi.waitUntil(() => latest() !== undefined);
  return {
    client,
    permissions,
    occupied: latest,
    drop(): void {
      online = false;
      cutStream?.();
    },
    restore(): void {
      online = true;
    },
  };
}

type WebRequest = (
  url: string,
  method: string,
  body?: unknown,
) => Promise<Response>;

/** A browser tab, reduced to its REST calls and one open event stream. */
async function openWeb(
  app: DaemonServerAppHandle,
  clientId: string,
): Promise<WebRequest> {
  const request: WebRequest = (url, method, body) =>
    Promise.resolve(
      app.app.request(url, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "x-ohbaby-client-id": clientId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  await request("/v1/clients", "POST", {
    clientId,
    startupIntent: { resumeSessionId: "root" },
  });
  const stream = await request("/v1/events", "GET");
  cleanups.push(() => stream.body?.cancel() ?? Promise.resolve());
  return request;
}

function send(
  tui: Tui,
  text: string,
  sessionId = "root",
): ReturnType<UiBackendClient["submitPromptAccepted"]> {
  return tui.client.submitPromptAccepted(text, {
    sessionId,
    clientRequestId: `request-${text}`,
  });
}

describe("one operator per session on a shared daemon", () => {
  it("lets other windows watch, but not send, queue, steer, stop or edit", async () => {
    const { app, backend, finishTurn, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    const web = await openWeb(app, "web");
    expect(b.occupied()).toBe(false);

    await send(a, "first");
    await vi.waitUntil(() => modelCalls() === 1);
    await vi.waitUntil(() => b.occupied() === true);
    expect(a.occupied()).toBe(false);
    const { promptId } = await send(a, "second");

    const { runId } = await b.client.getSessionControl({ sessionId: "root" });
    if (!runId) throw new Error("Expected an active run");
    const goal = {
      argv: ["ship", "it"],
      clientInvocationId: "goal",
      commandId: "goal",
      path: ["goal"],
      raw: "/goal ship it",
      rawArgs: "ship it",
      sessionId: "root",
      surface: "tui",
    };
    const attempts: readonly (() => Promise<unknown>)[] = [
      (): Promise<unknown> => send(b, "intruder"),
      (): Promise<unknown> =>
        b.client.steerQueuedPrompt({
          promptId,
          expectedRunId: runId,
          clientRequestId: "steer",
        }),
      (): Promise<unknown> => b.client.cancelQueuedPrompt({ promptId }),
      (): Promise<unknown> => b.client.acquirePromptEditLease({ promptId }),
      (): Promise<unknown> => b.client.abortRun(runId),
      (): Promise<unknown> => b.client.compactSession({ sessionId: "root" }),
      (): Promise<unknown> =>
        b.client.setPermission({ sessionId: "root", level: "full-access" }),
      (): Promise<unknown> => b.client.executeCommand(goal),
    ];
    for (const attempt of attempts)
      await expect(attempt()).rejects.toMatchObject(occupied);
    const rejected = await web("/v1/prompts", "POST", {
      text: "from web",
      clientRequestId: "web-1",
      sessionId: "root",
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ ok: false, error: occupied });

    // The observer still reads live progress.
    const texts = async (): Promise<readonly string[]> =>
      (await b.client.getSessionView({ sessionId: "root" })).prompts.map(
        (prompt) => prompt.text,
      );
    expect(await texts()).toEqual(["first", "second"]);

    await finishTurn();
    await vi.waitUntil(() => modelCalls() === 2);
    expect(b.occupied()).toBe(true);
    await finishTurn();
    await vi.waitUntil(() => b.occupied() === false);
    // Refused messages were never queued, and an idle session is free.
    expect((await backend.getSnapshot()).prompts).toHaveLength(2);
    await send(b, "after");
    await vi.waitUntil(() => a.occupied() === true);
  });

  it("leaves other sessions independent", async () => {
    const { app, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b", "other");
    await send(a, "root work");
    await send(b, "other work", "other");
    await vi.waitUntil(() => modelCalls() === 2);
    expect(a.occupied()).toBe(false);
    expect(b.occupied()).toBe(false);
  });

  it("releases at once when the operator exits, without touching its task", async () => {
    const { app, backend, finishTurn, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    await send(a, "work");
    await vi.waitUntil(() => modelCalls() === 1 && b.occupied() === true);
    await a.client.dispose();
    // The exit was announced: the reconnect wait has not passed yet.
    expect(
      (await backend.getSnapshot()).prompts?.map((prompt) => prompt.status),
    ).toEqual(["running"]);
    await expect(send(b, "takeover")).resolves.toBeTruthy();
    expect(modelCalls()).toBe(1);
    await finishTurn();
    await finishTurn();
    await vi.waitUntil(
      async () =>
        (await backend.getSnapshot()).prompts?.every(
          (prompt) => prompt.status === "succeeded",
        ) === true,
    );
    expect(modelCalls()).toBe(2);
  });

  it("releases at once when a browser announces its exit", async () => {
    const { app } = await daemon();
    const web = await openWeb(app, "web");
    const b = await openTui(app, "b");
    await web("/v1/prompts", "POST", {
      text: "work",
      clientRequestId: "web-1",
      sessionId: "root",
    });
    await vi.waitUntil(() => b.occupied() === true);
    const left = await web("/v1/clients/current", "DELETE");
    expect(await left.json()).toEqual({ ok: true });
    await expect(send(b, "takeover")).resolves.toBeTruthy();
  });

  it("keeps the session for a dropped client that reconnects in time", async () => {
    const { app, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    await send(a, "work");
    await vi.waitUntil(() => modelCalls() === 1);
    a.drop();
    await expect(send(b, "too early")).rejects.toMatchObject(occupied);
    a.restore();
    await expect(send(a, "more")).resolves.toBeTruthy();
    await expect(send(b, "still held")).rejects.toMatchObject(occupied);
  });

  it("hands a timed-out session to one of two rivals, and not back", async () => {
    const { app, backend, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    const c = await openTui(app, "c");
    await send(a, "work");
    await vi.waitUntil(() => modelCalls() === 1 && b.occupied() === true);
    a.drop();
    await vi.waitUntil(() => b.occupied() === false);

    const results = await Promise.allSettled([
      send(b, "from b"),
      send(c, "from c"),
    ]);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    expect(results).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining(occupied) as unknown,
    });

    a.restore();
    await expect(send(a, "back")).rejects.toMatchObject(occupied);
    // Asking again for what was already accepted is a read, not an operation.
    await expect(send(a, "work")).resolves.toMatchObject({
      clientRequestId: "request-work",
    });
    expect((await backend.getSnapshot()).prompts).toHaveLength(2);
    expect(modelCalls()).toBe(1);
  });

  it("takes over a pending approval without approving it, and answers it once", async () => {
    const { app, backend, modelCalls } = await daemon({ askApproval: true });
    const respond = vi.spyOn(backend, "respondPermission");
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    await send(a, "read the file");
    await vi.waitUntil(() =>
      b.permissions.some((event) => event.type === "permission.requested"),
    );
    const pending = async (): Promise<
      Awaited<ReturnType<UiBackendClient["getPermissionSnapshot"]>>["requests"]
    > =>
      (await b.client.getPermissionSnapshot({ rootSessionId: "root" }))
        .requests;
    const [request] = await pending();
    const choiceId = "reject";
    await expect(
      b.client.respondPermission(request.id, { choiceId }),
    ).rejects.toMatchObject(occupied);
    expect(respond).not.toHaveBeenCalled();

    a.drop();
    await vi.waitUntil(() => b.occupied() === false);
    expect(await pending()).toHaveLength(1);
    // An invalid answer neither resolves the request nor claims the session.
    await expect(
      b.client.respondPermission(request.id, { choiceId: "nonsense" }),
    ).rejects.toThrow();
    const c = await openTui(app, "c");
    expect(c.occupied()).toBe(false);
    expect(await pending()).toHaveLength(1);

    respond.mockClear();
    await b.client.respondPermission(request.id, { choiceId });
    await vi.waitUntil(() => c.occupied() === true);
    a.restore();
    await expect(
      a.client.respondPermission(request.id, { choiceId: "allow_once" }),
    ).rejects.toMatchObject(occupied);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond.mock.calls[0]?.[1]).toEqual({ choiceId });
    await vi.waitUntil(() => modelCalls() === 2);
  });

  it("never claims a session for selecting or reading it", async () => {
    const { app, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    const b = await openTui(app, "b");
    await send(a, "work");
    await vi.waitUntil(() => modelCalls() === 1 && b.occupied() === true);
    a.drop();
    await vi.waitUntil(() => b.occupied() === false);
    await b.client.selectSession("other");
    await b.client.selectSession("root");
    await b.client.getSessionView({ sessionId: "root" });
    const c = await openTui(app, "c");
    expect(c.occupied()).toBe(false);
    await send(c, "mine");
    await vi.waitUntil(() => b.occupied() === true);
  });

  it("does not change a session that runs elsewhere when opening it", async () => {
    const { app, backend, modelCalls } = await daemon();
    const a = await openTui(app, "a");
    await send(a, "work");
    await vi.waitUntil(() => modelCalls() === 1);
    const setPermission = vi.spyOn(backend, "setPermission");
    const web = await openWeb(app, "web");
    const opened = await web("/v1/clients", "POST", {
      clientId: "web",
      startupIntent: {
        resumeSessionId: "root",
        initialPermission: { level: "full-access" },
      },
    });
    expect(opened.status).toBe(200);
    expect(setPermission).not.toHaveBeenCalled();
  });

  it("requires authentication to watch, operate or leave", async () => {
    const { app } = await daemon();
    for (const [url, method] of [
      ["/v1/clients/current", "DELETE"],
      ["/api/events?clientId=a", "GET"],
      ["/api/rpc", "POST"],
    ]) {
      const response = await app.app.request(url, {
        method,
        headers: {
          authorization: "Bearer wrong",
          "x-ohbaby-client-id": "a",
        },
      });
      expect(response.status).toBe(401);
    }
  });
});
