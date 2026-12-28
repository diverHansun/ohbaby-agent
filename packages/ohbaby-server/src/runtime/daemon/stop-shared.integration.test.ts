import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import type { ProcessMatch } from "ohbaby-agent";
import { MaintenanceAdmission } from "../../coordination/maintenance-admission.js";
import { listenToNodeServer } from "../../transport/node-listen.js";
import { resolveDaemonScope } from "./scope.js";
import { SharedService } from "./shared-service.js";
import {
  inspectDaemonForMaintenance,
  inspectDaemonForUpgrade,
  stopDaemonFromState,
  type StopDaemonFromStateOptions,
} from "./stop.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

/** Real control routes and state files. Only the OS process-exit probe is simulated. */
async function service(clients: readonly string[] = []): Promise<{
  stop: typeof stopDaemonFromState;
  maintenance: (
    match: ProcessMatch,
  ) => ReturnType<typeof inspectDaemonForMaintenance>;
  inspect: (match: ProcessMatch) => ReturnType<typeof inspectDaemonForUpgrade>;
  connect: (client: string) => Promise<void>;
  writeState: (overrides?: object) => Promise<void>;
  requests: string[];
  stopped: ReturnType<typeof vi.fn>;
  reasons: string[];
  lock: (token: string) => Promise<void>;
  target: { pid: number; token: string };
}> {
  const home = await mkdtemp(join(tmpdir(), "ohbaby-shared-stop-"));
  const environment = { OHBABY_HOME: home };
  const scope = await resolveDaemonScope({ environment, workdir: home });
  const target = { pid: process.pid, token: "shared-fixture" };
  const authToken = "shared-auth";
  const packageVersion = "0.1.26";
  const reasons: string[] = [];
  const stopped = vi.fn();
  const shared = new SharedService({
    authToken,
    pidToken: target.token,
    packageVersion,
    admission: new MaintenanceAdmission(),
    reasons: (): Promise<string[]> => Promise.resolve(reasons),
    prepareExitItems: (): Promise<() => undefined> =>
      Promise.resolve(() => undefined),
    closeAdmission: (): boolean => true,
    shutdown: stopped,
  });
  const app = new Hono();
  const requests: string[] = [];
  app.use("*", (c, next) => {
    requests.push(c.req.path);
    return next();
  });
  shared.mount(app);
  app.get("/api/events", register);
  app.get("/v1/events", register);
  function register(c: import("hono").Context): Response {
    shared.connected(c.req.raw.signal, c.req.path, () => undefined);
    return c.json({ ok: true });
  }
  const listener = await listenToNodeServer({
    app,
    host: "127.0.0.1",
    port: 0,
  });
  cleanup.push(async () => {
    shared.dispose();
    await listener.stop();
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(dirname(scope.pidFilePath), { recursive: true });
  const lock = (token: string): Promise<void> =>
    writeFile(
      scope.pidFilePath,
      JSON.stringify({ ...target, token, startedAt: 1 }),
    );
  await lock(target.token);
  const writeState = (overrides: object = {}): Promise<void> =>
    writeFile(
      scope.stateFilePath,
      JSON.stringify({
        shared: true,
        status: "running",
        updatedAt: 1,
        pid: target.pid,
        pidToken: target.token,
        authToken,
        host: listener.host,
        port: listener.port,
        packageVersion,
        ...overrides,
      }),
    );
  await writeState();
  const attach = async (role: string): Promise<void> => {
    const res = await app.request("/api/service/attach", {
      method: "POST",
      headers: {
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        pidToken: target.token,
        packageVersion,
        protocol: 1,
        role,
        key: "a".repeat(64),
      }),
    });
    expect(res.status).toBe(200);
  };
  if (clients.includes("desktop")) await attach("desktop");
  if (clients.some((client) => client !== "desktop"))
    await attach("foreground");
  const connect = async (client: string): Promise<void> => {
    const res = await app.request(
      client === "tui" ? "/api/events" : "/v1/events",
      {
        headers: { "x-ohbaby-version": packageVersion },
      },
    );
    expect(res.status).toBe(200);
  };
  for (const client of clients)
    if (client === "web" || client === "tui") await connect(client);
  const stop = (
    options: StopDaemonFromStateOptions = {},
  ): ReturnType<typeof stopDaemonFromState> =>
    stopDaemonFromState({
      environment,
      workdir: home,
      matchProcess: () => Promise.resolve("same"),
      timeoutMs: 1500,
      pollMs: 5,
      observeProcess: () => (stopped.mock.calls.length ? "dead" : "alive"),
      ...options,
    });
  const inspect = (
    match: ProcessMatch,
  ): ReturnType<typeof inspectDaemonForUpgrade> =>
    inspectDaemonForUpgrade({
      environment,
      workdir: home,
      matchProcess: () => Promise.resolve(match),
    });
  return {
    stop,
    maintenance: (match) =>
      inspectDaemonForMaintenance({
        environment,
        workdir: home,
        matchProcess: () => Promise.resolve(match),
      }),
    inspect,
    connect,
    writeState,
    requests,
    stopped,
    reasons,
    lock,
    target,
  };
}

it.each([
  { clients: [], prompt: false },
  { clients: ["web"], prompt: false },
  { clients: ["desktop"], prompt: true },
  { clients: ["tui"], prompt: true },
  { clients: ["desktop", "tui"], prompt: true },
  { clients: ["desktop", "tui", "web"], prompt: true },
])(
  "confirms affected shared clients $clients, including a desktop with no open window",
  async ({ clients, prompt }) => {
    const { stop, stopped } = await service(clients);
    const confirm = vi.fn(() => Promise.resolve(false));
    const result = await stop({ confirm });
    if (prompt) {
      expect(result.cancelled).toBe(true);
      expect(stopped).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          desktop: clients.includes("desktop"),
          web: Number(clients.includes("web")),
          tui: Number(clients.includes("tui")),
        }),
      );
      expect(
        (await stop({ confirm: () => Promise.resolve(true) })).processExit,
      ).toBe("confirmed");
    } else {
      expect(confirm).not.toHaveBeenCalled();
      expect(result.processExit).toBe("confirmed");
    }
    expect(stopped).toHaveBeenCalledOnce();
  },
);

it("never lets maintenance consent to a busy stop or interrupt the desktop", async () => {
  const { stop, stopped, target } = await service(["desktop"]);
  const confirm = vi.fn(() => Promise.resolve(true));
  const result = await stop({ idleTarget: target, confirm });
  expect(result.rejection?.join(" ")).toContain("desktop");
  expect(confirm).not.toHaveBeenCalled();
  expect(stopped).not.toHaveBeenCalled();
});

it("does not transfer a late Web stream to a replacement foreground command", async () => {
  const app = new Hono();
  const shared = new SharedService({
    authToken: "bearer",
    pidToken: "owner",
    packageVersion: "0.1.26",
    admission: new MaintenanceAdmission(),
    reasons: (): Promise<string[]> => Promise.resolve([]),
    prepareExitItems: (): Promise<() => []> => Promise.resolve(() => []),
    closeAdmission: (): boolean => true,
    shutdown: vi.fn(),
  });
  shared.mount(app);
  const attach = (key: string): Promise<Response> | Response =>
    app.request("/api/service/attach", {
      method: "POST",
      headers: {
        authorization: "Bearer bearer",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        pidToken: "owner",
        packageVersion: "0.1.26",
        protocol: 1,
        role: "foreground",
        key: key.repeat(64),
      }),
    });
  const expire = vi.fn();
  let first: Response;
  app.get("/v1/events", async (c) => {
    await first.body?.cancel();
    expect((await attach("b")).ok).toBe(true);
    shared.connected(c.req.raw.signal, "slow-client", expire);
    return c.json({ ok: true });
  });
  try {
    first = await attach("a");
    expect((await app.request("/v1/events")).ok).toBe(true);
    expect(expire).toHaveBeenCalledOnce();
  } finally {
    shared.dispose();
  }
});

it("retains work and terminals until the user confirms the current set", async () => {
  const { stop, stopped, reasons } = await service();
  reasons.push("Queued prompt", "Waiting for approval", "Web terminal");
  expect((await stop()).cancelled).toBe(true);
  const changed = await stop({
    confirm: (impact) => {
      expect(impact.reasons).toEqual(reasons);
      reasons.push("New run");
      return Promise.resolve(true);
    },
  });
  expect(changed.rejection?.join(" ")).toContain("changed");
  const replaced = await stop({
    confirm: () => {
      reasons[0] = "Queued prompt 2";
      return Promise.resolve(true);
    },
  });
  expect(replaced.rejection?.join(" ")).toContain("changed");
  expect(stopped).not.toHaveBeenCalled();
  expect(
    (await stop({ confirm: () => Promise.resolve(true) })).processExit,
  ).toBe("confirmed");
});

it("does not apply confirmation to a replacement daemon", async () => {
  const { stop, stopped, lock } = await service(["desktop"]);
  const result = await stop({
    confirm: async () => {
      await lock("successor");
      return true;
    },
  });
  expect(result.reason).toContain("identity changed");
  expect(stopped).not.toHaveBeenCalled();
});

it("sends an upgrade request only to a verified shared service that holds its lock", async () => {
  const { stop, inspect, writeState, requests, stopped, lock, target } =
    await service();
  const running = await inspect("same");
  if (running.kind !== "running") throw new Error("Expected a running service");
  expect(requests).toEqual(["/api/service/status"]);
  const idleTarget = {
    ...target,
    confirmation: running.service.confirmation,
  };

  // The recorded port may belong to anyone by now.
  await expect(inspect("unverified")).resolves.toMatchObject({
    kind: "blocked",
  });
  await expect(inspect("gone")).resolves.toMatchObject({ kind: "notice" });
  for (const match of ["gone", "unverified"] as const)
    await expect(
      stop({ idleTarget, matchProcess: () => Promise.resolve(match) }),
    ).resolves.toMatchObject({ processExit: "unconfirmed" });
  await lock("successor");
  await expect(inspect("same")).resolves.toMatchObject({ kind: "blocked" });
  await lock(target.token);
  // Older services are left to the user, even when they are verified and idle.
  await writeState({ shared: undefined });
  await expect(inspect("same")).resolves.toMatchObject({
    kind: "blocked",
    reason: expect.stringContaining("older ohbaby service") as string,
  });
  await expect(
    stop({ idleTarget, matchProcess: () => Promise.resolve("same") }),
  ).resolves.toMatchObject({ processExit: "unconfirmed" });
  expect(requests).toEqual(["/api/service/status"]);
  expect(stopped).not.toHaveBeenCalled();
});

it.each([
  { clients: [], change: "connection" },
  { clients: ["foreground"], change: "connection" },
  { clients: ["web", "tui"], change: "work" },
])(
  "stops for an upgrade only while $clients is still what the user saw",
  async ({ clients, change }) => {
    const { stop, inspect, connect, stopped, reasons, target } =
      await service(clients);
    const matchProcess = (): Promise<ProcessMatch> => Promise.resolve("same");
    const found = await inspect("same");
    if (found.kind !== "running") throw new Error("Expected a running service");
    expect(found.service).toMatchObject({
      desktop: false,
      foreground: clients.length > 0,
      web: Number(clients.includes("web")),
      tui: Number(clients.includes("tui")),
      reasons: [],
    });
    const idleTarget = {
      ...target,
      confirmation: found.service.confirmation,
    };
    if (clients.length > 0) {
      if (change === "work") reasons.push("New run");
      else await connect("web");
      const changed = await stop({ idleTarget, matchProcess });
      expect(changed.rejection).toBeDefined();
      expect(stopped).not.toHaveBeenCalled();
      return;
    }
    await expect(stop({ idleTarget, matchProcess })).resolves.toMatchObject({
      processExit: "confirmed",
      requestAccepted: true,
    });
    expect(stopped).toHaveBeenCalledOnce();
  },
);

it("never contacts a reused or unverifiable PID during uninstall or manual stop", async () => {
  const { stop, maintenance, writeState, requests } = await service([
    "desktop",
  ]);
  requests.length = 0;
  await writeState({ startToken: "recorded" });
  await expect(maintenance("gone")).resolves.toMatchObject({ kind: "blocked" });
  await expect(
    stop({ matchProcess: () => Promise.resolve("gone") }),
  ).resolves.toMatchObject({ processExit: "not-running" });
  expect(requests).toEqual([]);
  let current: ProcessMatch = "same";
  const result = await stop({
    matchProcess: () => Promise.resolve(current),
    confirm: () => {
      current = "gone";
      return Promise.resolve(true);
    },
  });
  expect(result.processExit).toBe("unconfirmed");
  expect(requests).toEqual(["/api/service/status"]);

  // Even a legacy record may now point at an unrelated listener.
  await writeState();
  await expect(maintenance("unverified")).resolves.toMatchObject({
    kind: "blocked",
  });
  await expect(
    stop({
      matchProcess: () => Promise.resolve("unverified"),
      confirm: () => Promise.resolve(true),
    }),
  ).resolves.toMatchObject({ processExit: "unconfirmed" });
  expect(requests).toEqual(["/api/service/status"]);
});
