import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi, type MockInstance } from "vitest";
import type { CoreAPI, UiPromptCompletion } from "ohbaby-sdk";
import type { CliCommandRuntime } from "./cli/commands/types.js";
import { getCliPackageVersion } from "./package-version.js";

function mockRemoteHealth(): MockInstance<typeof fetch> {
  return vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json({ ok: true, packageVersion: getCliPackageVersion() }),
    );
}

describe("runOhbabyCli", () => {
  it("consumes desktop launch credentials before runtime setup and sends them only to serve", async () => {
    const { runOhbabyCli } = await import("./bin.js");
    const key = "test-private-launch-key";
    vi.stubEnv("OHBABY_DESKTOP", "1");
    vi.stubEnv("OHBABY_DESKTOP_KEY", key);
    const chunks: string[] = [];
    const output = { write: (chunk: string): number => chunks.push(chunk) };
    const startDaemonServer = vi.fn(() =>
      Promise.resolve({
        host: "127.0.0.1",
        port: 4096,
        url: "http://127.0.0.1:4096",
        scopeRoot: "/repo",
        reused: false,
        stop: () => Promise.resolve(),
      }),
    );
    const runServe = (): Promise<number> =>
      runOhbabyCli(
        ["node", "ohbaby", "serve", "--no-open"],
        { stdout: output, stderr: output },
        {
          createCoreHost: vi.fn(),
          loadRuntimeEnvIntoProcessEnv: () => {
            expect(process.env.OHBABY_DESKTOP).toBeUndefined();
            expect(process.env.OHBABY_DESKTOP_KEY).toBeUndefined();
          },
          startDaemonServer,
        },
      );
    try {
      expect(await runServe()).toBe(0);
      expect(startDaemonServer).toHaveBeenCalledWith(
        expect.objectContaining({ desktopKey: key }),
      );
      expect(chunks.join("")).not.toContain(key);
      vi.stubEnv("OHBABY_DESKTOP", "1");
      expect(await runServe()).not.toBe(0);
      expect(startDaemonServer).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("initializes proxy after env and disposes it when host startup fails", async () => {
    const { runOhbabyCli } = await import("./bin.js");
    const order: string[] = [];
    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "run", "hello"],
        {
          stdout: { write: () => undefined },
          stderr: { write: () => undefined },
        },
        {
          loadRuntimeEnvIntoProcessEnv: () => {
            order.push("env");
          },
          installSystemProxy: async () => {
            await Promise.resolve();
            order.push("proxy");
            return {
              dispose: async (): Promise<void> => {
                await Promise.resolve();
                order.push("proxy.dispose");
              },
            };
          },
          createCoreHost: () => {
            order.push("host");
            throw new Error("startup failed");
          },
        },
      ),
    ).rejects.toThrow("startup failed");
    expect(order).toEqual(["env", "proxy", "host", "proxy.dispose"]);
  });

  it.each(["--help", "--version", "serve status", "serve stop", "serve ps"])(
    "does not initialize networking for %s",
    async (command) => {
      const { runOhbabyCli } = await import("./bin.js");
      const installSystemProxy = vi.fn();
      await runOhbabyCli(
        ["node", "ohbaby", ...command.split(" ")],
        {
          stdout: { write: () => undefined },
          stderr: { write: () => undefined },
        },
        {
          loadRuntimeEnvIntoProcessEnv: () => undefined,
          installSystemProxy,
          createCoreHost: vi.fn(),
          readDaemonStatus: () => Promise.resolve(undefined),
          listDaemonConnections: () => Promise.resolve([]),
          stopDaemonFromState: () =>
            Promise.resolve({
              processExit: "not-running",
              cleanup: "confirmed",
            }),
        },
      );
      expect(installSystemProxy).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "retains serve proxy until shutdown and skips reused server (%s)",
    async (reused) => {
      const { runOhbabyCli } = await import("./bin.js");
      const order: string[] = [];
      let cleanup: (() => Promise<void>) | undefined;
      const installSystemProxy = vi.fn(async () => {
        await Promise.resolve();
        order.push("proxy");
        return {
          dispose: async (): Promise<void> => {
            await Promise.resolve();
            order.push("proxy.dispose");
          },
        };
      });
      await runOhbabyCli(
        ["node", "ohbaby", "serve", "--no-open"],
        {
          stdout: { write: () => undefined },
          stderr: { write: () => undefined },
        },
        {
          loadRuntimeEnvIntoProcessEnv: () => {
            order.push("env");
          },
          installSystemProxy,
          createCoreHost: vi.fn(),
          startDaemonServer: async (options) => {
            if (!reused) await options.beforeBackendStart?.();
            cleanup = options.backendCleanup;
            order.push("server");
            return {
              host: "127.0.0.1",
              port: 4096,
              url: "http://127.0.0.1:4096",
              scopeRoot: "/repo",
              reused,
              stop: async (): Promise<void> => {
                await cleanup?.();
              },
            };
          },
        },
      );
      expect(order).toEqual(
        reused ? ["env", "server"] : ["env", "proxy", "server"],
      );
      await cleanup?.();
      expect(order).toEqual(
        reused
          ? ["env", "server"]
          : ["env", "proxy", "server", "proxy.dispose"],
      );
    },
  );

  it("recognizes npm symlinked bin entrypoints on Unix-like platforms", async () => {
    vi.resetModules();
    const tempDir = join(tmpdir(), "ohbaby-bin");
    const realBinPath = join(
      tempDir,
      "lib",
      "node_modules",
      "ohbaby-cli",
      "dist",
      "bin.js",
    );
    const linkedBinPath = join(tempDir, "bin", "ohbaby");
    const realpath = (value: string): string =>
      value === linkedBinPath ? realBinPath : value;

    const { isDirectCliInvocation } = await import("./bin.js");

    expect(
      isDirectCliInvocation(
        pathToFileURL(realBinPath).href,
        linkedBinPath,
        realpath,
      ),
    ).toBe(true);
  });

  it("loads the CLI version from package metadata", async () => {
    vi.resetModules();
    const getCliPackageVersion = vi.fn(() => "9.9.9");
    vi.doMock("./package-version.js", () => ({
      getCliPackageVersion,
    }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by injected dependencies");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    try {
      await import("./bin.js");

      expect(getCliPackageVersion).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("./package-version.js");
      vi.doUnmock("ohbaby-agent");
      vi.doUnmock("./tui/index.js");
    }
  });

  it("answers a lone --version or --install-info without loading the runtime", async () => {
    vi.resetModules();
    const loaded: string[] = [];
    for (const name of ["ohbaby-agent", "ohbaby-server"])
      vi.doMock(name, () => {
        loaded.push(name);
        throw new Error(`${name} was loaded`);
      });
    const home = join(tmpdir(), "ohbaby-install-info-missing");
    vi.stubEnv("OHBABY_HOME", home);
    vi.stubEnv("OHBABY_DESKTOP", "1");
    vi.stubEnv("OHBABY_DESKTOP_KEY", "test-private-launch-key");
    let stdout = "";
    const output = { write: (chunk: string): string => (stdout += chunk) };
    try {
      const { runOhbabyCli } = await import("./bin.js");
      const run = (...args: string[]): Promise<number> => {
        stdout = "";
        return runOhbabyCli(["node", "ohbaby", ...args], {
          stdout: output,
          stderr: output,
        });
      };
      expect(await run("--version")).toBe(0);
      expect(stdout).toBe(`${getCliPackageVersion()}\n`);
      expect(process.env.OHBABY_DESKTOP).toBeUndefined();
      expect(process.env.OHBABY_DESKTOP_KEY).toBeUndefined();
      expect(await run("--install-info")).toBe(0);
      expect(stdout.endsWith("}\n")).toBe(true);
      expect(JSON.parse(stdout)).toEqual({
        kind: "other",
        version: getCliPackageVersion(),
        arch: process.arch,
        home,
      });
      expect(loaded).toEqual([]);
      // Any other combination still goes through the full parser.
      for (const args of [
        ["--install-info", "--version"],
        ["--version", "extra"],
        ["serve", "--install-info"],
      ])
        await expect(run(...args)).rejects.toThrow();
      expect(loaded).toContain("ohbaby-agent");
      expect(stdout).toBe("");
    } finally {
      vi.unstubAllEnvs();
      vi.doUnmock("ohbaby-agent");
      vi.doUnmock("ohbaby-server");
    }
  });

  it("rejects --install-info combined with a command", async () => {
    const { runOhbabyCli } = await import("./bin.js");
    let stderr = "";
    const code = await runOhbabyCli(
      ["node", "ohbaby", "serve", "--install-info"],
      {
        stdout: { write: () => undefined },
        stderr: { write: (chunk: string): string => (stderr += chunk) },
      },
      {
        createCoreHost: vi.fn(),
        loadRuntimeEnvIntoProcessEnv: () => undefined,
      },
    );
    expect(code).toBe(2);
    expect(stderr).toContain("install-info");
  });

  it("starts the default terminal through ohbaby-agent without loading ohbaby-server", async () => {
    vi.resetModules();
    const core = createCore();
    const cleanupOrder: string[] = [];
    const dispose = vi.fn(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));
      cleanupOrder.push("host.finished");
    });
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const buildCoreAPIImpl = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const logger = { emit: vi.fn() };
    const clockAnomalyDefinition = {};
    const disposeDiagnostics = vi.fn(() => {
      cleanupOrder.push("diagnostics.closed");
      return Promise.resolve();
    });
    let diagnosticsUnavailable: (() => void) | undefined;
    const createProcessLogger = vi.fn(
      (options: { readonly onUnavailable?: () => void }) => {
        diagnosticsUnavailable = options.onUnavailable;
        return Promise.resolve({
          dispose: disposeDiagnostics,
          flush: vi.fn(() => Promise.resolve()),
          logFilePath: "/logs/tui.jsonl",
          logger,
        });
      },
    );
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const activeNotice = vi.fn();
    const renderTerminalUi = vi.fn(
      (options: {
        readonly reportDurationClockAnomaly?: (identity: string) => void;
        readonly subscribeDiagnosticsUnavailable?: (
          listener: () => void,
        ) => () => void;
      }) => {
        options.reportDurationClockAnomaly?.("request-1");
        options.subscribeDiagnosticsUnavailable?.(activeNotice);
        diagnosticsUnavailable?.();
        return { waitUntilExit };
      },
    );
    const stderr: string[] = [];
    vi.doMock("ohbaby-agent", async (importOriginal) => ({
      ...(await importOriginal<typeof import("ohbaby-agent")>()),
      buildCoreAPIImpl,
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: async (): Promise<void> => {
            await Promise.resolve();
            cleanupOrder.push("proxy.closed");
          },
        }),
      ),
      createProcessLogger,
      durationClockAnomaly: clockAnomalyDefinition,
      loadRuntimeEnvIntoProcessEnv,
    }));
    vi.doMock("ohbaby-server", () => {
      throw new Error(
        "ohbaby-server should not be loaded for default terminal",
      );
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby"], {
        stderr: { write: (chunk: string) => stderr.push(chunk) },
      }),
    ).resolves.toBe(0);
    expect(loadRuntimeEnvIntoProcessEnv).toHaveBeenCalledTimes(1);
    expect(buildCoreAPIImpl).toHaveBeenCalledWith({
      diagnosticsFilePath: "/logs/tui.jsonl",
      watchModelConfig: true,
      inProcess: true,
      logger,
    });
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(logger.emit).toHaveBeenCalledWith(clockAnomalyDefinition, {
      identity: "request-1",
    });
    expect(
      renderTerminalUi.mock.calls[0]?.[0].subscribeDiagnosticsUnavailable,
    ).toBeTypeOf("function");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(disposeDiagnostics).toHaveBeenCalledTimes(1);
    expect(cleanupOrder).toEqual([
      "host.finished",
      "diagnostics.closed",
      "proxy.closed",
    ]);
    expect(activeNotice).toHaveBeenCalledOnce();
    expect(stderr).toEqual([]);
  });

  it("starts the terminal UI through injected host dependencies", async () => {
    vi.resetModules();
    const core = createCore();
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const dispose = vi.fn(() => Promise.resolve());
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--mode", "plan", "--permission", "full-access"],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(loadRuntimeEnvIntoProcessEnv).toHaveBeenCalledTimes(1);
    expect(createCoreHost).toHaveBeenCalledWith({
      diagnosticsRole: "tui",
      inProcess: true,
      mode: "plan",
      permission: "full-access",
    });
    const renderCalls = renderTerminalUi.mock.calls as unknown as [
      {
        readonly client: unknown;
        readonly subscribeEvents: unknown;
      },
    ][];
    const renderOptions = renderCalls[0]?.[0] as
      | {
          readonly client: unknown;
          readonly subscribeEvents: unknown;
        }
      | undefined;
    expect(renderOptions?.client).toBeTypeOf("object");
    expect(renderOptions?.subscribeEvents).toBeTypeOf("function");
    const handler = vi.fn();
    (
      renderOptions?.subscribeEvents as
        | ((nextHandler: typeof handler) => unknown)
        | undefined
    )?.(handler);
    expect(subscribeEvents).toHaveBeenCalledWith(handler);
    expect(waitUntilExit).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("reports a late diagnostics failure after the terminal UI exits", async () => {
    vi.resetModules();
    const core = createCore();
    const stderr: string[] = [];
    let diagnosticsUnavailable = false;
    const dispose = vi.fn((): Promise<void> => {
      diagnosticsUnavailable = true;
      return Promise.resolve();
    });
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      diagnosticsUnavailable: (): boolean => diagnosticsUnavailable,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({ renderTerminalUi }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby"],
        {
          stderr: { write: (chunk: string) => stderr.push(chunk) },
          stdout: { write: vi.fn() },
        },
        { createCoreHost, loadRuntimeEnvIntoProcessEnv },
      ),
    ).resolves.toBe(0);
    expect(waitUntilExit).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(stderr.join("")).toBe(
      "Diagnostics file logging became unavailable; the session continued without it.\n",
    );
  });

  it("prints a lightweight coexistence notice before starting an in-process terminal", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const readServeCoexistenceNotice = vi.fn(() =>
      Promise.resolve("serve is running\n"),
    );
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by injected dependencies");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(() => ({
        waitUntilExit: (): Promise<void> => Promise.resolve(),
      })),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby"],
        { stderr: { write: (chunk: string) => stderr.push(chunk) } },
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv: () => Promise.resolve(),
          readServeCoexistenceNotice,
        },
      ),
    ).resolves.toBe(0);
    expect(readServeCoexistenceNotice).toHaveBeenCalledTimes(1);
    expect(stderr.join("")).toContain("serve is running");
  });

  it("rejects the removed --in-process flag", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "--in-process"], {
        stderr: { write: (chunk: string) => stderr.push(chunk) },
        stdout: { write: vi.fn() },
      }),
    ).resolves.toBe(2);
    expect(stderr.join("")).toContain("Unknown argument");
  });

  it("rejects the removed --daemon flag", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "--daemon"], {
        stderr: { write: (chunk: string) => stderr.push(chunk) },
        stdout: { write: vi.fn() },
      }),
    ).resolves.toBe(2);
    expect(stderr.join("")).toContain("Unknown argument");
  });

  it("rejects the removed --no-daemon alias", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "--no-daemon"], {
        stderr: { write: (chunk: string) => stderr.push(chunk) },
        stdout: { write: vi.fn() },
      }),
    ).resolves.toBe(2);
    expect(stderr.join("")).toContain("Unknown argument");
  });

  it("starts terminal recovery without a legacy snapshot preflight when resuming", async () => {
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--resume", "session_2"],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(createCoreHost).toHaveBeenCalledWith({
      diagnosticsRole: "tui",
      inProcess: true,
      resume: "session_2",
    });
    expect(core.getSnapshot).not.toHaveBeenCalled();
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("passes remote server options to the terminal host", async () => {
    vi.resetModules();
    const installSystemProxy = vi.fn();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--remote-port", "4096"],
        {},
        {
          installSystemProxy,
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(createCoreHost).toHaveBeenCalledWith({
      diagnosticsRole: "tui",
      remoteHost: "127.0.0.1",
      remotePort: 4096,
    });
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(installSystemProxy).not.toHaveBeenCalled();
  });

  it.each([
    { packageVersion: "0.0.1", status: 200 },
    { packageVersion: "9999.0.0", status: 200 },
    { packageVersion: undefined, status: 200 },
    { packageVersion: getCliPackageVersion(), status: 403 },
  ])(
    "rejects remote TUI access before initializing any session (%o)",
    async ({ packageVersion, status }) => {
      vi.resetModules();
      const connect = vi.fn();
      vi.doMock("ohbaby-server", () => ({ createRemoteCoreApiHost: connect }));
      vi.doMock("ohbaby-agent", () => ({
        buildCoreAPIImpl: vi.fn(),
        installSystemProxy: vi.fn(),
        loadRuntimeEnvIntoProcessEnv: vi.fn(),
      }));
      const { runOhbabyCli } = await import("./bin.js");
      const health = mockRemoteHealth().mockResolvedValue(
        status === 403
          ? new Response("Run ohbaby serve to enable access.", { status })
          : Response.json({ ok: true, packageVersion }),
      );
      const stderr = { write: vi.fn() };
      try {
        expect(
          await runOhbabyCli(
            [
              "node",
              "ohbaby",
              "--remote-port",
              "4096",
              "--remote-auth-token",
              "token_1",
            ],
            { stderr },
          ),
        ).toBe(1);
        expect(health).toHaveBeenCalledWith(
          "http://127.0.0.1:4096/api/health",
          expect.objectContaining({
            headers: {
              authorization: "Bearer token_1",
              "x-ohbaby-client-kind": "tui",
              "x-ohbaby-version": getCliPackageVersion(),
            },
          }),
        );
        expect(connect).not.toHaveBeenCalled();
        expect(stderr.write).toHaveBeenCalledWith(
          expect.stringContaining(
            status === 403
              ? "Remote TUI access denied. Check --remote-auth-token and run ohbaby serve"
              : `Remote TUI ${getCliPackageVersion()} requires a matching daemon (found ${packageVersion ?? "unknown"})`,
          ),
        );
      } finally {
        health.mockRestore();
      }
    },
  );

  it("loads explicit remote hosts from ohbaby-server", async ({
    onTestFinished,
  }) => {
    const health = mockRemoteHealth();
    onTestFinished(() => {
      health.mockRestore();
    });
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const createRemoteCoreApiHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const buildCoreAPIImpl = vi.fn(() => {
      throw new Error("agent host should not be used for explicit remote");
    });
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl,
      loadRuntimeEnvIntoProcessEnv,
    }));
    vi.doMock("ohbaby-server", () => ({
      createRemoteCoreApiHost,
      readDaemonStatus: vi.fn(),
      startDaemonServer: vi.fn(),
      stopDaemonFromState: vi.fn(),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "--remote-port", "4096"]),
    ).resolves.toBe(0);
    expect(createRemoteCoreApiHost).toHaveBeenCalledWith({
      tui: {
        version: getCliPackageVersion(),
        onDisconnect: expect.any(Function) as unknown,
      },
      directory: process.cwd(),
      host: "127.0.0.1",
      port: 4096,
      startupIntent: { startupSessionMode: { type: "fresh" } },
    });
    expect(buildCoreAPIImpl).not.toHaveBeenCalled();
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("preserves receiver-dependent methods on explicit remote hosts", async ({
    onTestFinished,
  }) => {
    const health = mockRemoteHealth();
    onTestFinished(() => {
      health.mockRestore();
    });
    vi.resetModules();
    const core = Object.assign(createCore(), {
      snapshotCalls: 0,
      getSnapshot(): Promise<void> {
        this.snapshotCalls += 1;
        return Promise.resolve();
      },
    });
    const dispose = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const createRemoteCoreApiHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const renderTerminalUi = vi.fn((options: { readonly client: CoreAPI }) => ({
      waitUntilExit: async (): Promise<void> => {
        await options.client.getSnapshot();
      },
    }));
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(() => {
        throw new Error("agent host should not be used for explicit remote");
      }),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("ohbaby-server", () => ({
      createRemoteCoreApiHost,
      readDaemonStatus: vi.fn(),
      startDaemonServer: vi.fn(),
      stopDaemonFromState: vi.fn(),
    }));
    vi.doMock("./tui/index.js", () => ({ renderTerminalUi }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "--remote-port", "4096"]),
    ).resolves.toBe(0);
    expect(core.snapshotCalls).toBe(1);
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("maps remote auth and startup intent before loading ohbaby-server", async ({
    onTestFinished,
  }) => {
    const health = mockRemoteHealth();
    onTestFinished(() => {
      health.mockRestore();
    });
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const createRemoteCoreApiHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const buildCoreAPIImpl = vi.fn(() => {
      throw new Error("agent host should not be used for explicit remote");
    });
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl,
      loadRuntimeEnvIntoProcessEnv,
    }));
    vi.doMock("ohbaby-server", () => ({
      createRemoteCoreApiHost,
      readDaemonStatus: vi.fn(),
      startDaemonServer: vi.fn(),
      stopDaemonFromState: vi.fn(),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli([
        "node",
        "ohbaby",
        "--remote-port",
        "4096",
        "--remote-auth-token",
        "token_1",
        "--resume",
        "session_1",
        "--mode",
        "plan",
        "--permission",
        "full-access",
      ]),
    ).resolves.toBe(0);
    expect(createRemoteCoreApiHost).toHaveBeenCalledWith({
      tui: {
        version: getCliPackageVersion(),
        onDisconnect: expect.any(Function) as unknown,
      },
      authToken: "token_1",
      directory: process.cwd(),
      host: "127.0.0.1",
      port: 4096,
      startupIntent: {
        initialPermission: { level: "full-access", mode: "plan" },
        resumeSessionId: "session_1",
        startupSessionMode: { type: "fresh" },
      },
    });
    expect(buildCoreAPIImpl).not.toHaveBeenCalled();
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("passes an explicit remote server auth token to the terminal host", async () => {
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        [
          "node",
          "ohbaby",
          "--remote-port",
          "4096",
          "--remote-auth-token",
          "token_1",
        ],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(createCoreHost).toHaveBeenCalledWith({
      diagnosticsRole: "tui",
      remoteAuthToken: "token_1",
      remoteHost: "127.0.0.1",
      remotePort: 4096,
    });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("preserves resume options when using a remote server", async () => {
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--remote-port", "4096", "--resume", "session_1"],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(createCoreHost).toHaveBeenCalledWith({
      diagnosticsRole: "tui",
      remoteHost: "127.0.0.1",
      remotePort: 4096,
      resume: "session_1",
    });
    expect(core.getSnapshot).not.toHaveBeenCalled();
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("preflights the terminal UI when continuing the latest session at startup", async () => {
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const waitUntilExit = vi.fn(() => Promise.resolve());
    const renderTerminalUi = vi.fn(() => ({ waitUntilExit }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--continue"],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(createCoreHost).toHaveBeenCalledWith({
      continue: true,
      diagnosticsRole: "tui",
      inProcess: true,
    });
    expect(core.getSnapshot).not.toHaveBeenCalled();
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("rejects resume and continue together before rendering", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const renderTerminalUi = vi.fn();
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--resume", "session_2", "--continue"],
        {
          stderr: { write: (chunk: string) => stderr.push(chunk) },
          stdout: { write: vi.fn() },
        },
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(2);
    expect(stderr.join("")).toContain(
      "--resume and --continue cannot be used together",
    );
    expect(createCoreHost).not.toHaveBeenCalled();
    expect(renderTerminalUi).not.toHaveBeenCalled();
  });

  it("preserves cancellable subagent reads and root identity through the default TUI RPC host", async () => {
    vi.resetModules();
    const listSignal = new AbortController();
    const viewSignal = new AbortController();
    let viewReceived: AbortSignal | undefined;
    const backendCancelled = vi.fn();
    const list = vi.fn((input: import("ohbaby-sdk").UiSubagentQuery) => {
      input.signal?.throwIfAborted();
      expect(input).toMatchObject({
        rootSessionId: "root-session",
        before: "history-cursor",
        bindingGeneration: 7,
      });
      expect(input.signal).toBe(listSignal.signal);
      return Promise.resolve({
        executions: [],
        hasMore: false,
        waiting: true,
        approvalBlocked: false,
        activeCount: 3,
        completedCount: 0,
      });
    });
    const view = vi.fn(
      (
        input: import("ohbaby-sdk").UiSubagentQuery & { executionId: string },
      ): Promise<never> => {
        viewReceived = input.signal;
        input.signal?.throwIfAborted();
        expect(input).toMatchObject({
          rootSessionId: "root-session",
          executionId: "child-execution",
          bindingGeneration: 7,
        });
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener(
            "abort",
            () => {
              backendCancelled();
              reject(new Error("Backend read cancelled"));
            },
            { once: true },
          );
        });
      },
    );
    const core = Object.assign(createCore(), {
      listSubagentExecutions: list,
      getSubagentExecutionView: view,
    });
    const dispose = vi.fn(() => Promise.resolve());
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: (options: {
        client: CoreAPI;
      }): { waitUntilExit(): Promise<void> } => ({
        waitUntilExit: async (): Promise<void> => {
          const listing = await options.client.listSubagentExecutions?.({
            rootSessionId: "root-session",
            before: "history-cursor",
            bindingGeneration: 7,
            signal: listSignal.signal,
          });
          expect(listing?.activeCount).toBe(3);
          const pending = options.client.getSubagentExecutionView?.({
            rootSessionId: "root-session",
            executionId: "child-execution",
            bindingGeneration: 7,
            signal: viewSignal.signal,
          });
          const rejected = expect(pending).rejects.toMatchObject({
            name: "AbortError",
          });
          await vi.waitFor(() => {
            expect(viewReceived).toBe(viewSignal.signal);
          });
          viewSignal.abort();
          await rejected;
          expect(backendCancelled).toHaveBeenCalledOnce();
        },
      }),
    }));
    const { runOhbabyCli } = await import("./bin.js");
    expect(
      await runOhbabyCli(
        ["node", "ohbaby"],
        {},
        {
          loadRuntimeEnvIntoProcessEnv: () => Promise.resolve(),
          createCoreHost: () => ({
            core,
            callbacks: { subscribeEvents: (): (() => void) => () => undefined },
            dispose,
          }),
        },
      ),
    ).toBe(0);
    expect(list).toHaveBeenCalledOnce();
    expect(view).toHaveBeenCalledOnce();
    expect(core.selectSession).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("leaves resume errors to the subscribed session recovery UI", async () => {
    vi.resetModules();
    const core = createCore();
    core.getSnapshot.mockRejectedValue(new Error("Session not found: missing"));
    const dispose = vi.fn(() => Promise.resolve());
    const createCoreHost = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    const loadRuntimeEnvIntoProcessEnv = vi.fn(() => Promise.resolve());
    const subscribeEvents = vi.fn((): (() => void) => () => undefined);
    const renderTerminalUi = vi.fn(() => ({
      waitUntilExit: (): Promise<void> => Promise.resolve(),
    }));
    vi.doMock("ohbaby-agent", () => {
      throw new Error("agent should be loaded only by the default loader");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi,
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "--resume", "missing"],
        {},
        {
          createCoreHost,
          loadRuntimeEnvIntoProcessEnv,
        },
      ),
    ).resolves.toBe(0);
    expect(renderTerminalUi).toHaveBeenCalledTimes(1);
    expect(core.getSnapshot).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("runs a prompt through the run subcommand and disposes resources", async () => {
    vi.resetModules();
    const core = createCore();
    const dispose = vi.fn(() => Promise.resolve());
    const unsubscribe = vi.fn();
    const subscribeEvents = vi.fn(() => unsubscribe);
    const buildCoreAPIImpl = vi.fn(() => ({
      callbacks: { subscribeEvents },
      core,
      dispose,
    }));
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl,
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("ohbaby-server", () => {
      throw new Error("ohbaby-server should not be loaded for run subcommand");
    });
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "run", "hello", "world"]),
    ).resolves.toBe(0);
    expect(core.submitPromptAndWait).toHaveBeenCalledWith("hello world");
    expect(buildCoreAPIImpl).toHaveBeenCalledOnce();
    expect(buildCoreAPIImpl).not.toHaveBeenCalledWith(
      expect.objectContaining({ watchModelConfig: true }),
    );
    expect(subscribeEvents).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("rejects the old prompt flag instead of accepting bare startup prompts", async () => {
    vi.resetModules();
    const stderr: string[] = [];
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(["node", "ohbaby", "-p", "hello"], {
        stderr: { write: (chunk: string) => stderr.push(chunk) },
        stdout: { write: vi.fn() },
      }),
    ).resolves.toBe(2);
    expect(stderr.join("")).toContain("Unknown argument");
  });

  it("starts the serve subcommand through default runtime dependencies", async ({
    onTestFinished,
  }) => {
    vi.resetModules();
    const stdout: string[] = [];
    const openUrl = vi.fn(() => Promise.resolve());
    const startServeForeground = vi.fn<CliCommandRuntime["startDaemonServer"]>(
      () =>
        Promise.resolve({
          host: "127.0.0.1",
          port: 4096,
          reused: false,
          scopeRoot: "/repo",
          stop: vi.fn(() => Promise.resolve()),
          url: "http://127.0.0.1:4096",
        }),
    );
    vi.doMock("ohbaby-agent", () => ({
      installSystemProxy: vi.fn(() =>
        Promise.resolve({
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      ),
      buildCoreAPIImpl: vi.fn(),
      loadRuntimeEnvIntoProcessEnv: vi.fn(() => Promise.resolve()),
    }));
    const inspectServeTarget = vi.fn();
    vi.doMock("./cli/foreground.js", () => ({ startServeForeground }));
    onTestFinished(() => {
      vi.doUnmock("./cli/foreground.js");
    });
    vi.doMock("ohbaby-server", () => ({
      readDaemonStatus: vi.fn(() => Promise.resolve(undefined)),
      inspectServeTarget,
      stopDaemonFromState: vi.fn(() => Promise.resolve("not-running")),
    }));
    vi.doMock("./tui/index.js", () => ({
      renderTerminalUi: vi.fn(),
    }));

    const { runOhbabyCli } = await import("./bin.js");

    await expect(
      runOhbabyCli(
        ["node", "ohbaby", "serve", "--port", "4096"],
        {
          stdout: { write: (chunk: string) => stdout.push(chunk) },
        },
        { openUrl },
      ),
    ).resolves.toBe(0);
    const serveOptions = startServeForeground.mock.calls.at(0)?.[0];
    expect(startServeForeground).toHaveBeenCalledWith(
      serveOptions,
      getCliPackageVersion(),
      inspectServeTarget,
    );
    expect(serveOptions).toMatchObject({
      host: "127.0.0.1",
      port: 4096,
    });
    const webAssetsDir = serveOptions?.webAssetsDir ?? "";
    expect(basename(webAssetsDir)).toBe("web");
    expect(basename(dirname(webAssetsDir))).toBe("dist");
    expect(stdout.join("")).toBe("ohbaby web ready: http://127.0.0.1:4096\n");
    expect(openUrl).toHaveBeenCalledWith("http://127.0.0.1:4096");
  });
});

function createCore(): {
  readonly getSessionIndex: ReturnType<typeof vi.fn>;
  readonly getSelectedSessionId: ReturnType<typeof vi.fn>;
  readonly createSession: ReturnType<typeof vi.fn>;
  readonly selectSession: ReturnType<typeof vi.fn>;
  readonly getPermissionSnapshot: ReturnType<typeof vi.fn>;
  readonly subscribePermissionEvents: ReturnType<typeof vi.fn>;
  readonly acquirePromptEditLease: ReturnType<typeof vi.fn>;
  readonly abortRun: ReturnType<typeof vi.fn>;
  readonly updateSessionModel: ReturnType<typeof vi.fn>;
  readonly selectDefaultModel: ReturnType<typeof vi.fn>;
  readonly selectSubagentModel: ReturnType<typeof vi.fn>;
  readonly updateSessionReasoning: ReturnType<typeof vi.fn>;
  readonly renameSession: ReturnType<typeof vi.fn>;
  readonly exportSession: ReturnType<typeof vi.fn>;
  readonly forkSession: ReturnType<typeof vi.fn>;
  readonly rewindSession: ReturnType<typeof vi.fn>;
  readonly openSideChat: ReturnType<typeof vi.fn>;
  readonly listSideChats: ReturnType<typeof vi.fn>;
  readonly closeSideChat: ReturnType<typeof vi.fn>;
  readonly archiveSession: ReturnType<typeof vi.fn>;
  readonly compactSession: ReturnType<typeof vi.fn>;
  readonly connectModel: ReturnType<typeof vi.fn>;
  readonly steerQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly resendSteerInput: ReturnType<typeof vi.fn>;
  readonly cancelQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly resubmitRetainedPrompt: ReturnType<typeof vi.fn>;
  readonly editQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly executeCommand: ReturnType<typeof vi.fn>;
  readonly getContextWindowUsage: ReturnType<typeof vi.fn>;
  readonly getCurrentModel: ReturnType<typeof vi.fn>;
  readonly getSnapshot: ReturnType<typeof vi.fn>;
  readonly listCommands: ReturnType<typeof vi.fn>;
  readonly probeModelContextWindow: ReturnType<typeof vi.fn>;
  readonly respondInteraction: ReturnType<typeof vi.fn>;
  readonly respondPermission: ReturnType<typeof vi.fn>;
  readonly releasePromptEditLease: ReturnType<typeof vi.fn>;
  readonly renewPromptEditLease: ReturnType<typeof vi.fn>;
  readonly setPermission: ReturnType<typeof vi.fn>;
  readonly setSearchApiKey: ReturnType<typeof vi.fn>;
  readonly submitPromptAccepted: ReturnType<typeof vi.fn>;
  readonly submitPromptAndWait: ReturnType<typeof vi.fn>;
  readonly waitForPrompt: ReturnType<typeof vi.fn>;
} {
  const prompt = promptCompletion().prompt;
  return {
    getSessionIndex: vi.fn(() => Promise.resolve([])),
    getSelectedSessionId: vi.fn(() => Promise.resolve(null)),
    createSession: vi.fn(() => Promise.resolve()),
    selectSession: vi.fn(() => Promise.resolve()),
    getPermissionSnapshot: vi.fn(() => Promise.resolve()),
    subscribePermissionEvents: vi.fn(() => () => undefined),
    acquirePromptEditLease: vi.fn(() =>
      Promise.resolve({
        editLeaseId: "lease_1",
        expiresAt: "2026-08-14T00:01:00.000Z",
        ownerClientId: "client_1",
        prompt,
      }),
    ),
    abortRun: vi.fn(() => Promise.resolve()),
    updateSessionModel: vi.fn(() => Promise.reject(new Error("unused"))),
    selectDefaultModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    selectSubagentModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    updateSessionReasoning: vi.fn(() =>
      Promise.reject(new Error("Unused reasoning test stub")),
    ),
    renameSession: vi.fn(() =>
      Promise.reject(new Error("Unused rename test stub")),
    ),
    exportSession: vi.fn(() => Promise.reject(new Error("Not implemented"))),
    forkSession: vi.fn(() => Promise.reject(new Error("unused"))),
    rewindSession: vi.fn(() => Promise.reject(new Error("unused"))),
    openSideChat: vi.fn(() => Promise.reject(new Error("unused"))),
    listSideChats: vi.fn(() => Promise.resolve({ sideChats: [] })),
    closeSideChat: vi.fn(() => Promise.resolve()),
    archiveSession: vi.fn(() => Promise.resolve()),
    steerQueuedPrompt: vi.fn(() => Promise.reject(new Error("unused"))),
    resendSteerInput: vi.fn(() => Promise.reject(new Error("unused"))),
    cancelQueuedPrompt: vi.fn(() => Promise.resolve(prompt)),
    compactSession: vi.fn(() => Promise.resolve()),
    connectModel: vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "ZENMUX_API_KEY",
        baseUrl: "https://api.example.com",
        envPath: ".env",
        interfaceProvider: "openai-compatible",
        model: "example-model",
        modelJsonPath: "model.json",
        provider: "example",
        saved: true,
      } as const),
    ),
    setSearchApiKey: vi.fn(() =>
      Promise.resolve({
        apiKeyEnv: "TAVILY_API_KEY",
        envPath: ".env",
        provider: "tavily",
        searchJsonPath: "search.json",
      } as const),
    ),
    executeCommand: vi.fn(() => Promise.resolve()),
    resubmitRetainedPrompt: vi.fn(() =>
      Promise.reject(new Error("Unused retained resubmission stub")),
    ),
    editQueuedPrompt: vi.fn(() => Promise.resolve(prompt)),
    getContextWindowUsage: vi.fn(() => Promise.resolve(null)),
    getCurrentModel: vi.fn(() => Promise.resolve(null)),
    getSnapshot: vi.fn(() => Promise.resolve()),
    listCommands: vi.fn(() => Promise.resolve({ commands: [] })),
    probeModelContextWindow: vi.fn(() =>
      Promise.resolve({
        contextWindowSource: "default",
        contextWindowTokens: 128_000,
      } as const),
    ),
    respondInteraction: vi.fn(() => Promise.resolve()),
    respondPermission: vi.fn(() => Promise.resolve()),
    releasePromptEditLease: vi.fn(() => Promise.resolve(prompt)),
    renewPromptEditLease: vi.fn(() =>
      Promise.resolve({
        editLeaseId: "lease_1",
        expiresAt: "2026-08-14T00:01:00.000Z",
        ownerClientId: "client_1",
        prompt,
      }),
    ),
    setPermission: vi.fn(() =>
      Promise.resolve({
        level: "default",
        mode: "auto",
        sessionRules: [],
      } as const),
    ),
    submitPromptAccepted: vi.fn(() =>
      Promise.resolve({
        clientRequestId: "request_1",
        createdAt: "2026-08-14T00:00:00.000Z",
        promptId: "prompt_1",
        sessionId: "session_1",
        status: "queued" as const,
        userMessageId: "message_1",
      }),
    ),
    submitPromptAndWait: vi.fn(() => Promise.resolve(promptCompletion())),
    waitForPrompt: vi.fn(() => Promise.resolve(promptCompletion())),
  };
}

function promptCompletion(): UiPromptCompletion {
  return {
    prompt: {
      clientRequestId: "request_1",
      createdAt: "2026-08-14T00:00:00.000Z",
      endedAt: "2026-08-14T00:00:01.000Z",
      promptId: "prompt_1",
      scopeKey: "/workspace",
      sessionId: "session_1",
      status: "succeeded" as const,
      text: "hello",
      updatedAt: "2026-08-14T00:00:01.000Z",
      userMessageId: "message_1",
    },
  };
}
