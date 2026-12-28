import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DaemonState } from "ohbaby-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startServeForeground, type InspectServeTarget } from "./foreground.js";
import { explainStartupFailure } from "./startup-failure.js";

// Real child processes report over IPC. fetch is replaced, so no port is used.

const state: DaemonState = {
  shared: true,
  status: "running",
  updatedAt: 1,
  pid: process.pid,
  pidToken: "test-host",
  host: "127.0.0.1",
  port: 9876,
  packageVersion: "0.1.27",
  authToken: "test-api",
};

describe("launching the service", () => {
  const argv = process.argv;
  const execArgv = process.execArgv;
  const directories: string[] = [];
  afterEach(async () => {
    process.argv = argv;
    process.execArgv = execArgv;
    vi.restoreAllMocks();
    await Promise.all(
      directories
        .splice(0)
        .map((path) => rm(path, { recursive: true, force: true })),
    );
  });

  /** The launcher runs this same command again, so point it at a stand-in. */
  async function child(script: string): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "ohbaby-foreground-"));
    directories.push(directory);
    const path = join(directory, "service.cjs");
    await writeFile(path, script);
    process.argv = [process.execPath, path];
    process.execArgv = [];
  }

  function attachable(): {
    readonly signals: AbortSignal[];
    readonly paths: string[];
  } {
    const signals: AbortSignal[] = [];
    const paths: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      paths.push(
        new URL(input instanceof Request ? input.url : input).pathname,
      );
      const signal = init?.signal;
      if (signal) signals.push(signal);
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller): void {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    ok: true,
                    protocol: 1,
                    packageVersion: state.packageVersion,
                  }) + "\n",
                ),
              );
              signal?.addEventListener("abort", () => {
                controller.error(signal.reason);
              });
            },
          }),
        ),
      );
    });
    return { signals, paths };
  }

  it("proves its own child to the inspection and passes on its cleanup notice", async () => {
    await child(`
      process.send({ ready: true, pidToken: "mine", cleanupUnconfirmed: true, diagnosticsFilePath: "/logs/serve" });
      setTimeout(() => {}, 1500);
    `);
    const network = attachable();
    const running: boolean[] = [];
    const inspect: InspectServeTarget = (_options, { launched }) => {
      if (!launched) return Promise.resolve(undefined);
      running.push(launched.isRunning());
      return Promise.resolve({
        ...state,
        pid: launched.pid,
        pidToken: launched.token,
      });
    };
    const active = await startServeForeground({}, "0.1.27", inspect);
    expect(running).toEqual([true]);
    expect(active).toMatchObject({
      reused: false,
      cleanupUnconfirmed: true,
      diagnosticsFilePath: "/logs/serve",
    });
    expect(network.paths).toEqual(["/api/service/attach"]);
    await active.stop();
    await active.waitUntilClosed?.();
  });

  it("treats a concurrent winner as reused and drops the loser's notice", async () => {
    await child(`
      process.send({ ready: true, pidToken: "mine", cleanupUnconfirmed: true });
      setTimeout(() => {}, 200);
    `);
    const network = attachable();
    const active = await startServeForeground(
      {},
      "0.1.27",
      (_options, { launched }) =>
        Promise.resolve(
          launched ? { ...state, pidToken: "winner" } : undefined,
        ),
    );
    expect(active.reused).toBe(true);
    expect(active.cleanupUnconfirmed).toBeUndefined();
    expect(network.paths).toContain("/v1/scopes/open");
    await active.stop();
    await active.waitUntilClosed?.();
  });

  it("keeps a failed start's own error and its retryable reason", async () => {
    await child(`
      console.error("Another ohbaby startup still holds daemon.pid.recovery.");
      process.send({ startupReason: "record", fileName: "daemon.pid.recovery" });
      process.exitCode = 2;
    `);
    const inspect = vi.fn<InspectServeTarget>(() => Promise.resolve(undefined));
    const error: unknown = await startServeForeground(
      {},
      "0.1.27",
      inspect,
    ).catch((reason: unknown) => reason);
    expect(error).toMatchObject({
      startupReason: "record",
      fileName: "daemon.pid.recovery",
    });
    // One launch, one look for another winner, no second launch.
    expect(inspect).toHaveBeenCalledTimes(2);
    const { message } = explainStartupFailure(error as Error, "/logs");
    expect(message).toContain("daemon.pid.recovery");
    expect(message).toContain(join("/logs", "serve"));
    expect(message).toMatch(/do not delete/i);
  });

  it("reports a newer database at once", async () => {
    await child(`console.error("database is newer"); process.exitCode = 78;`);
    const inspect = vi.fn<InspectServeTarget>(() => Promise.resolve(undefined));
    await expect(
      startServeForeground({}, "0.1.27", inspect),
    ).rejects.toMatchObject({ code: "DATABASE_NEWER_THAN_PROGRAM" });
    expect(inspect).toHaveBeenCalledOnce();
  });

  it.each(["inspect", "launch", "attach"] as const)(
    "gives up at the deadline while waiting in %s",
    async (stage) => {
      await child(`
        setTimeout(() => process.connected && process.send({ ready: true, pidToken: "mine" }), 1200);
        process.on("disconnect", () => {});
        setTimeout(() => process.exit(), 1400);
      `);
      let aborted = false;
      const network = vi.spyOn(globalThis, "fetch").mockImplementation(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(init.signal?.reason as Error);
            });
          }),
      );
      const inspect = vi.fn<InspectServeTarget>(() =>
        stage === "inspect"
          ? new Promise(() => undefined)
          : Promise.resolve(stage === "attach" ? state : undefined),
      );
      const started = performance.now();
      const error: unknown = await startServeForeground(
        {},
        "0.1.27",
        inspect,
        300,
      ).catch((reason: unknown) => reason);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(error).toMatchObject({ startupReason: "timeout" });
      expect(explainStartupFailure(error as Error, "/logs").message).toMatch(
        /may still be starting/,
      );
      // A late ready message must not lead to another check or a connection.
      if (stage === "launch") await delay(1_300);
      expect(inspect).toHaveBeenCalledOnce();
      expect(network).toHaveBeenCalledTimes(stage === "attach" ? 1 : 0);
      expect(aborted).toBe(stage === "attach");
    },
  );

  it("does not disconnect an established client when the deadline passes", async () => {
    const network = attachable();
    const active = await startServeForeground(
      {},
      "0.1.27",
      () => Promise.resolve(state),
      200,
    );
    await delay(400);
    expect(network.signals.every((signal) => !signal.aborted)).toBe(true);
    await active.stop();
    await active.waitUntilClosed?.();
  });
});
