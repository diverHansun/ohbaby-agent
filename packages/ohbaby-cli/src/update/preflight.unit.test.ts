import { once } from "node:events";
import http from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProcessMatch } from "ohbaby-agent";
import type { DaemonUpgradeStatus } from "ohbaby-server";
import {
  reviewUpgrade,
  runUninstallPreflight,
  runUpgradePreflight,
  type InstallPreflightOptions,
  type UpgradePreflightRuntime,
} from "./preflight.js";
import * as windowsProcesses from "./windows-processes.js";

const { resolveOhbabyHome, readProcessStart } =
  await vi.importActual<typeof import("ohbaby-agent")>("ohbaby-agent");
const {
  inspectDaemonForMaintenance,
  inspectDaemonForUpgrade,
  stopDaemonFromState,
} = await vi.importActual<typeof import("ohbaby-server")>("ohbaby-server");

const deadPid = 2_000_000_000;
const currentPid = process.pid;
const current = await readProcessStart(currentPid);
if (current.state !== "present") throw new Error("Process start unavailable");
const marker = (pid: number) =>
  pid === currentPid ? current.startToken : undefined;
const pidToken = "original";
let home: string;
let daemon: string;

function preflight(overrides: Partial<InstallPreflightOptions> = {}) {
  return runUninstallPreflight(
    {
      installMethod: { kind: "script", installDir: join(home, "install") },
      env: { ...process.env, OHBABY_HOME: home },
      ...overrides,
    },
    {
      resolveOhbabyHome,
      // Isolate the legacy project-local daemon lookup as well as OHBABY_HOME.
      inspectDaemonForMaintenance: (options) =>
        inspectDaemonForMaintenance({ ...options, workdir: home }),
      stopDaemonFromState: (options) =>
        stopDaemonFromState({ ...options, workdir: home }),
    },
  );
}

async function writeDaemonState(
  pid: number,
  token = pidToken,
  endpoint = { host: "127.0.0.1", port: 40409 },
  service: { desktop?: boolean; shared?: boolean } = {},
): Promise<void> {
  await writeFile(
    join(daemon, "daemon-state.json"),
    JSON.stringify({
      pid,
      pidToken: token,
      startToken: marker(pid),
      status: "running",
      updatedAt: 1,
      ...endpoint,
      ...service,
      authToken: "service-auth",
    }),
  );
}

async function writeLock(pid: number, token = pidToken) {
  await writeFile(
    join(daemon, "daemon.pid"),
    JSON.stringify({ pid, token, startedAt: 1, startToken: marker(pid) }),
  );
}

async function writeReport(
  name: string,
  token = pidToken,
  status = "confirmed",
) {
  await writeFile(
    join(daemon, name),
    JSON.stringify({
      pid: deadPid,
      pidToken: token,
      recordedAt: 2,
      cleanup: { status, errors: [] },
    }),
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ohbaby-preflight-"));
  daemon = join(home, "server");
  await mkdir(daemon);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

describe("uninstall preflight", () => {
  it("protects a legacy desktop service before Windows checks or shutdown", async () => {
    const list = vi
      .spyOn(windowsProcesses, "findWindowsInstallBlockers")
      .mockResolvedValue([]);
    await writeDaemonState(currentPid, pidToken, undefined, { desktop: true });
    await writeLock(currentPid);
    expect(
      await preflight({
        platform: "win32",
        installMethod: { kind: "npm", prefix: home },
      }),
    ).toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("before uninstalling the CLI")],
    });
    expect(list).not.toHaveBeenCalled();
  });

  it("allows an installation without a daemon identity", async () => {
    expect(await preflight()).toEqual({ ok: true, stoppedDaemon: false });
  });

  it("refuses an owner lock without state and a mismatched state", async () => {
    await writeLock(currentPid);
    expect(await preflight()).toMatchObject({ ok: false });
    await writeDaemonState(currentPid, "different");
    expect(await preflight()).toMatchObject({ ok: false });
  });

  it.each(["daemon-shutdown.json", "daemon-state.json.shutdown-original.json"])(
    "requires a matching confirmed cleanup report from %s even on retry",
    async (name) => {
      await writeDaemonState(deadPid);
      expect(await preflight()).toMatchObject({ ok: false });
      await writeReport(name, "different");
      expect(await preflight()).toMatchObject({ ok: false });
      await writeReport(name, pidToken, "unconfirmed");
      expect(await preflight()).toMatchObject({ ok: false });
      await writeReport(name);
      expect(await preflight()).toEqual({ ok: true, stoppedDaemon: false });
      await writeLock(currentPid, "successor");
      expect(await preflight()).toMatchObject({ ok: false });
    },
  );

  it("checks Windows process ownership only for npm installations", async () => {
    const list = vi
      .spyOn(windowsProcesses, "findWindowsInstallBlockers")
      .mockResolvedValue([71]);
    await writeDaemonState(currentPid);
    await writeLock(currentPid);
    const npm = { kind: "npm" as const, prefix: home };
    expect(
      await preflight({ platform: "win32", installMethod: npm }),
    ).toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("PID 71")],
    });
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ OHBABY_HOME: home }),
      currentPid,
      home,
    );
    list.mockClear();

    await Promise.all([
      rm(join(daemon, "daemon.pid")),
      rm(join(daemon, "daemon-state.json")),
    ]);
    await preflight({ platform: "linux", installMethod: npm });
    await preflight({ platform: "win32" });
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects a daemon that starts after the first inspection", async () => {
    vi.spyOn(windowsProcesses, "findWindowsInstallBlockers").mockImplementation(
      async () => {
        await writeDaemonState(currentPid, "successor");
        await writeLock(currentPid, "successor");
        return [];
      },
    );
    expect(
      await preflight({
        platform: "win32",
        installMethod: { kind: "npm", prefix: home },
      }),
    ).toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("daemon changed")],
    });
  });

  it("does not send credentials to a non-local state address", async () => {
    await writeDaemonState(currentPid, pidToken, {
      host: "192.0.2.14",
      port: 40409,
    });
    await writeLock(currentPid);
    const result = await preflight();
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.reasons.join("\n")).toContain(
        "listening on a local address",
      );
  });

  for (const { status, host, bind, authority } of [
    { status: 409, host: "0.0.0.0", bind: "127.0.0.1", authority: "127.0.0.1" },
    { status: 404, host: "0.0.0.0", bind: "127.0.0.1", authority: "127.0.0.1" },
    { status: 404, host: "[::]", bind: "::1", authority: "[::1]" },
  ]) {
    it(`handles HTTP ${String(status)} directly with ${host} mapped to loopback`, async (context) => {
      const received = vi.fn();
      const server = http.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        request.on("end", () => {
          received(
            request.url,
            request.headers.host,
            request.headers.authorization,
            body,
          );
          response.writeHead(status, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ reasons: ["Active prompt request-1"] }),
          );
        });
      });
      server.listen(0, bind);
      try {
        await once(server, "listening");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          bind === "::1" &&
          (code === "EAFNOSUPPORT" || code === "EADDRNOTAVAIL")
        ) {
          context.skip();
          return;
        }
        throw error;
      }
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Expected a TCP listener");
        await writeDaemonState(currentPid, pidToken, {
          host,
          port: address.port,
        });
        await writeLock(currentPid);
        const fetch = vi.fn(() =>
          Promise.resolve(new Response(null, { status: 404 })),
        );
        vi.stubGlobal("fetch", fetch);
        const globalConnection = vi
          .spyOn(http.globalAgent, "createConnection")
          .mockImplementation(() => {
            throw new Error("Global HTTP transport must not be used");
          });

        const result = await preflight();
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.reasons.join("\n")).toContain(
            status === 404 ? "ohbaby serve stop" : "Active prompt request-1",
          );
        }
        expect(fetch).not.toHaveBeenCalled();
        expect(globalConnection).not.toHaveBeenCalled();
        expect(received).toHaveBeenCalledTimes(1);
        expect(received).toHaveBeenCalledWith(
          "/api/shutdown/idle",
          `${authority}:${String(address.port)}`,
          "Bearer service-auth",
          JSON.stringify({ pidToken }),
        );
      } finally {
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    });
  }
});

describe("upgrade review and preflight", () => {
  const script = { kind: "script" as const, installDir: "/install" };
  let match: ProcessMatch;
  let stop: ReturnType<
    typeof vi.fn<UpgradePreflightRuntime["stopDaemonFromState"]>
  >;

  beforeEach(() => {
    match = "gone";
    stop = vi.fn();
  });

  /** Real records on disk, unless a test scripts what the service reports. */
  function runtime(
    ...scripted: readonly DaemonUpgradeStatus[]
  ): Omit<UpgradePreflightRuntime, "inspectDaemonForMaintenance"> {
    const remaining = [...scripted];
    return {
      resolveOhbabyHome,
      stopDaemonFromState: stop,
      inspectDaemonForUpgrade: (options) => {
        const next = remaining.shift();
        return next
          ? Promise.resolve(next)
          : inspectDaemonForUpgrade({
              ...options,
              workdir: home,
              matchProcess: () => Promise.resolve(match),
            });
      },
    };
  }

  const environment = (): NodeJS.ProcessEnv => ({
    OHBABY_HOME: home,
    OHBABY_LOG_DIR: join(home, "logs"),
  });

  async function review(using = runtime(), platform?: NodeJS.Platform) {
    return reviewUpgrade({ env: environment(), platform }, using);
  }

  async function approve(using = runtime()) {
    const result = await review(using);
    if (!result.ok) throw new Error(result.reasons.join("\n"));
    return result;
  }

  it("asks nothing extra without records or after a confirmed exit", async () => {
    for (const prepare of [
      () => Promise.resolve(),
      async () => {
        await writeDaemonState(deadPid);
        await writeReport("daemon-shutdown.json");
      },
    ]) {
      await prepare();
      const { daemon, needsYes, warnings } = await approve();
      expect({ needsYes, warnings }).toEqual({ needsYes: false, warnings: [] });
      await expect(
        runUpgradePreflight(
          { approved: daemon, installMethod: script, env: environment() },
          runtime(),
        ),
      ).resolves.toEqual({ ok: true, stoppedDaemon: false });
    }
    expect(stop).not.toHaveBeenCalled();
  });

  it("reminds about a missing report and needs a yes for an unconfirmed one", async () => {
    await writeDaemonState(deadPid);
    const reminder = await approve();
    expect(reminder.needsYes).toBe(false);
    expect(reminder.warnings.join("\n")).toContain(
      "Tasks may still be running",
    );
    await writeReport("daemon-shutdown.json", pidToken, "unconfirmed");
    const risk = await approve();
    expect(risk.needsYes).toBe(true);
    expect(risk.warnings.join("\n")).toContain(join(home, "logs", "serve"));

    const options = {
      installMethod: script,
      env: environment(),
    };
    await expect(
      runUpgradePreflight({ ...options, approved: risk.daemon }, runtime()),
    ).resolves.toMatchObject({ ok: true });
    // The reminder was about other evidence, so its answer no longer counts.
    await expect(
      runUpgradePreflight({ ...options, approved: reminder.daemon }, runtime()),
    ).resolves.toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("changed")],
    });
    await writeLock(deadPid, "successor");
    await expect(
      runUpgradePreflight({ ...options, approved: risk.daemon }, runtime()),
    ).resolves.toMatchObject({ ok: false });
  });

  it("blocks an unverified process and names the logs", async () => {
    await writeDaemonState(currentPid);
    await writeLock(currentPid);
    match = "unverified";
    await expect(review()).resolves.toMatchObject({
      ok: false,
      reasons: [
        expect.stringContaining("Cannot verify"),
        expect.stringContaining(join(home, "logs", "serve")),
      ],
    });
  });

  const target = { pid: deadPid, token: pidToken };
  const running = (
    service: object = {},
    fingerprint = "running",
  ): Extract<DaemonUpgradeStatus, { kind: "running" }> => ({
    kind: "running",
    fingerprint,
    target,
    service: {
      desktop: false,
      foreground: false,
      web: 0,
      tui: 0,
      reasons: [],
      confirmation: "seen",
      packageVersion: "0.1.27",
      ...service,
    },
  });

  it("explains which connections an update would end", async () => {
    await expect(approve(runtime(running()))).resolves.toMatchObject({
      needsYes: false,
      warnings: [],
    });
    const connected = await approve(
      runtime(running({ foreground: true, web: 1, tui: 2 })),
    );
    expect(connected.needsYes).toBe(true);
    expect(connected.warnings[0]).toContain(
      "end the foreground ohbaby serve command and disconnect 1 Web client and disconnect 2 remote TUIs",
    );
    await expect(
      review(runtime(running({ desktop: true })), "darwin"),
    ).resolves.toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("Command+Q")],
    });
    await expect(
      review(runtime(running({ reasons: ["Active \u001b[31mprompt"] }))),
    ).resolves.toMatchObject({
      ok: false,
      reasons: [
        expect.stringMatching(
          /unfinished work.*ohbaby serve stop.*all clients/u,
        ),
        "Active prompt",
      ],
    });
  });

  const preflightRunning = (
    ...later: readonly DaemonUpgradeStatus[]
  ): ReturnType<typeof runUpgradePreflight> =>
    runUpgradePreflight(
      { approved: running(), installMethod: script, env: environment() },
      runtime(...later),
    );
  const exited = {
    processExit: "confirmed",
    cleanup: "confirmed",
    requestAccepted: true,
    target,
  } as const;

  it("binds the stop to the connections that were approved", async () => {
    stop.mockResolvedValue(exited);
    await expect(
      preflightRunning(running(), {
        kind: "clear",
        fingerprint: "after",
        target,
      }),
    ).resolves.toEqual({ ok: true, stoppedDaemon: true });
    expect(stop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledWith(
      expect.objectContaining({
        idleTarget: { ...target, confirmation: "seen" },
      }),
    );
    stop.mockClear();
    for (const changed of [
      running({ confirmation: "other" }),
      running({}, "successor"),
      { kind: "clear", fingerprint: "running" } as const,
    ])
      await expect(preflightRunning(changed)).resolves.toMatchObject({
        ok: false,
        reasons: [expect.stringContaining("changed")],
      });
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "notice", fingerprint: "after", target } as const,
    { kind: "risk", fingerprint: "after", target } as const,
    { kind: "blocked", reason: "unverified" } as const,
    {
      kind: "clear",
      fingerprint: "after",
      target: { ...target, token: "successor" },
    } as const,
  ])(
    "does not install when its own stop leaves $kind behind",
    async (after) => {
      stop.mockResolvedValue({ ...exited, cleanup: "unknown" });
      await expect(preflightRunning(running(), after)).resolves.toMatchObject({
        ok: false,
        stoppedDaemon: true,
        reasons: expect.arrayContaining([
          expect.stringContaining("run ohbaby update again"),
        ]) as string[],
      });
    },
  );

  it("ignores only a verified running service in the Windows npm check", async () => {
    const list = vi
      .spyOn(windowsProcesses, "findWindowsInstallBlockers")
      .mockResolvedValue([71]);
    const check = (
      approved: Parameters<typeof runUpgradePreflight>[0]["approved"],
    ) =>
      runUpgradePreflight(
        {
          approved,
          env: environment(),
          installMethod: { kind: "npm", prefix: home },
          platform: "win32",
        },
        runtime(approved),
      );
    await expect(check(running())).resolves.toMatchObject({
      ok: false,
      reasons: [expect.stringContaining("PID 71")],
    });
    await check({ kind: "notice", fingerprint: "reused", target });
    expect(list.mock.calls.map(([, pid]) => pid)).toEqual([deadPid, undefined]);
    expect(stop).not.toHaveBeenCalled();
  });
});
