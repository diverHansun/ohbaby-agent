import type { UiCurrentModelConfig, UiPermissionState } from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectViewModel } from "../ui/session/selectors.js";
import { DEFAULT, fakeDaemon } from "./fake-daemon.test-support.js";
import { AUTO_LIMITS } from "./model-limits.test-support.js";
import { createOhbabyWebRuntime, type OhbabyWebRuntime } from "./index.js";

const runtimes: OhbabyWebRuntime[] = [];
beforeEach(() => {
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      location: { pathname: "/", search: "" },
      history: { state: null, replaceState: () => undefined },
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { visibilityState: "visible" }),
  );
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  vi.unstubAllGlobals();
});

async function start(fetchImpl: typeof fetch): Promise<OhbabyWebRuntime> {
  const runtime = createOhbabyWebRuntime(
    { baseUrl: "http://127.0.0.1:4096", clientId: "review", token: "test" },
    { fetch: fetchImpl },
  );
  runtimes.push(runtime);
  await runtime.ready;
  await vi.waitFor(() => {
    expect({
      loaded: runtime.store.getSnapshot().currentModelLoaded,
      error: runtime.store.getSnapshot().error,
    }).toEqual({ loaded: true, error: null });
  });
  return runtime;
}

function connectedClient(
  runtime: OhbabyWebRuntime,
): NonNullable<OhbabyWebRuntime["client"]> {
  const client = runtime.client;
  if (!client) throw new Error("Expected connected client");
  return client;
}

const fullAccess: UiPermissionState = {
  mode: "auto",
  level: "full-access",
  sessionRules: [],
};

const sessions = ["A", "B"].map((id) => ({
  id,
  title: id,
  updatedAt: "2026-12-04",
  workspaceDirectory: DEFAULT,
  workingDirectory: DEFAULT,
  executionMode: "auto" as const,
  permissionLevel: id === "A" ? ("full-access" as const) : ("default" as const),
}));

it("uses the bound session's settings and ignores instance-level updates", async () => {
  const daemon = fakeDaemon(sessions);
  const runtime = await start(daemon.fetch);
  const level = (): UiPermissionState["level"] | undefined =>
    selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel;
  await runtime.openSession("A", DEFAULT);
  await vi.waitFor(() => {
    expect(level()).toBe("full-access");
  });
  await runtime.openSession("B", DEFAULT);
  await vi.waitFor(() => {
    expect(level()).toBe("default");
  });
  daemon.emit(
    DEFAULT,
    { type: "permission.updated", permission: fullAccess },
    10,
  );
  await connectedClient(runtime).getCurrentModel();
  expect(level()).toBe("default");
  await expect(
    connectedClient(runtime).setPermission({
      sessionId: "A",
      level: "full-access",
    }),
  ).rejects.toThrow();
  expect(daemon.requests.some((r) => r.path === "/v1/permission")).toBe(false);
});

it("a late permission acknowledgment cannot update the next session", async () => {
  const daemon = fakeDaemon(sessions);
  let resolve!: (response: Response) => void;
  const runtime = await start(async (input, init) => {
    if (
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/v1/permission"
    )
      return new Promise<Response>((done) => {
        resolve = done;
      });
    return daemon.fetch(input, init);
  });
  await runtime.openSession("A", DEFAULT);
  await vi.waitFor(() => {
    expect(
      selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel,
    ).toBe("full-access");
  });
  const pending = connectedClient(runtime).setPermission({
    sessionId: "A",
    level: "default",
  });
  await runtime.openSession("B", DEFAULT);
  resolve(Response.json({ ok: true, permission: fullAccess }));
  await pending;
  await vi.waitFor(() => {
    expect(
      selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel,
    ).toBe("default");
  });
});

it("recovers a committed change after a lost response without repeating the write", async () => {
  const daemon = fakeDaemon(sessions.map((session) => ({ ...session })));
  let writes = 0;
  const runtime = await start(async (input, init) => {
    if (
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/v1/permission"
    ) {
      writes++;
      const session = daemon.sessions.get("A");
      if (!session) throw new Error("Missing test session A");
      session.permissionLevel = "default";
      throw new TypeError("Failed to fetch");
    }
    return daemon.fetch(input, init);
  });
  await runtime.openSession("A", DEFAULT);
  const currentLevel = (): UiPermissionState["level"] | undefined =>
    selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel;
  await vi.waitFor(() => {
    expect(currentLevel()).toBe("full-access");
  });
  await expect(
    connectedClient(runtime).setPermission({
      sessionId: "A",
      level: "default",
    }),
  ).rejects.toThrow();
  await vi.waitFor(() => {
    expect(currentLevel()).toBe("default");
  });
  expect(writes).toBe(1);
});

it("only includes draft choices on a new session's admission", async () => {
  const daemon = fakeDaemon();
  const runtime = await start(daemon.fetch);
  runtime.store.setDraftPermission({ level: "full-access", mode: "plan" });
  const receipt = await runtime.submitPrompt("first", {
    clientRequestId: "draft-first",
  });
  expect(
    daemon.requests.find((request) => request.path === "/v1/prompts")?.body,
  ).toMatchObject({
    initialPermission: { level: "full-access", mode: "plan" },
  });
  await vi.waitFor(() => {
    expect(
      selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel,
    ).toBe("full-access");
  });
  await runtime.submitPrompt("second", {
    sessionId: receipt.sessionId,
    clientRequestId: "existing",
  });
  expect(
    daemon.requests.filter((request) => request.path === "/v1/prompts").at(-1)
      ?.body,
  ).not.toHaveProperty("initialPermission");
  await runtime.openDraft();
  expect(
    selectViewModel(runtime.store.getSnapshot()).composer.permissionLevel,
  ).toBe("default");
});

it("keeps an old daemon from silently ignoring draft Ask on both admission paths", async () => {
  const daemon = fakeDaemon();
  const runtime = await start((input, init) => {
    // Even if registration advertised support, the current hello is authoritative.
    if (
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/v1/events"
    )
      daemon.sessionSettingsSupported = false;
    return daemon.fetch(input, init);
  });
  const composer = selectViewModel(runtime.store.getSnapshot()).composer;
  expect(composer.permissionLevel).toBeUndefined();
  expect(composer.mode).toBeUndefined();
  expect(composer.permissionUnavailable).toMatch(/update the daemon/i);
  const initialPermission = { level: "default" } as const;
  await expect(
    runtime.submitPrompt("first", {
      clientRequestId: "first",
      initialPermission,
    }),
  ).rejects.toThrow(/update the daemon/i);
  await expect(
    connectedClient(runtime).executeCommand({
      commandId: "skill.review",
      clientInvocationId: "check",
      clientRequestId: "skill-first",
      path: ["review"],
      argv: [],
      raw: "/review",
      rawArgs: "",
      surface: "tui",
      initialPermission,
    }),
  ).rejects.toThrow(/update the daemon/i);
  expect(
    daemon.requests.filter(
      (req) =>
        req.method === "POST" &&
        ["/v1/prompts", "/v1/commands"].includes(req.path),
    ),
  ).toEqual([]);
  expect(runtime.store.getSnapshot().unknownPromptRequests).toEqual([]);
});

it("shares an invalidation read with model subscribers and refreshes on focus without SSE", async () => {
  const daemon = fakeDaemon();
  let model: UiCurrentModelConfig | null = null;
  let reads = 0;
  const runtime = await start(async (input, init) => {
    if (
      new URL(input instanceof Request ? input.url : input).pathname ===
      "/v1/model"
    ) {
      reads++;
      await Promise.resolve();
      return Response.json({ ok: true, model });
    }
    return daemon.fetch(input, init);
  });
  const client = connectedClient(runtime);
  let observed: UiCurrentModelConfig | null | undefined;
  client.subscribeEvents((event) => {
    if (event.type === "model.invalidated")
      void client.getCurrentModel().then((value) => {
        observed = value;
      });
  });
  model = {
    id: "test-model",
    source: "default",
    provider: "local",
    baseUrl: "http://127.0.0.1:9/v1",
    interfaceProvider: "openai-compatible",
    model: "first",
    ...AUTO_LIMITS,
    contextWindowTokens: 32000,
  };
  const before = reads;
  daemon.emit(DEFAULT, { type: "model.invalidated" });
  await vi.waitFor(() => {
    expect(observed?.model).toBe("first");
  });
  expect(reads - before).toBe(1);
  model = { ...model, model: "external" };
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => {
    expect(runtime.store.getSnapshot().currentModel?.model).toBe("external");
  });
});

it("rejects Auto-review drafts before posting to a sessionSettings-only daemon", async () => {
  const daemon = fakeDaemon();
  daemon.autoReviewSupported = false;
  const runtime = await start(daemon.fetch);
  expect(runtime.store.getSnapshot().sessionSettingsSupported).toBe(true);
  expect(selectViewModel(runtime.store.getSnapshot()).autoReviewSupported).toBe(
    false,
  );
  await expect(
    runtime.submitPrompt("first", {
      clientRequestId: "draft-auto",
      initialPermission: { level: "auto-review" },
    }),
  ).rejects.toThrow(/Update the daemon to use Auto-review/);
  expect(daemon.requests.filter((req) => req.path === "/v1/prompts")).toEqual(
    [],
  );
});
