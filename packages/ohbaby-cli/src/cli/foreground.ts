import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import semver from "semver";
import type { DaemonState, inspectServeTarget } from "ohbaby-server";
import type {
  CliRunningDaemonServer,
  CliStartDaemonServerOptions,
} from "./commands/types.js";
import { EXIT_CODES } from "./exit-codes.js";
import { readStartupFailure, type StartupFailure } from "./startup-failure.js";

const STARTUP_TIMEOUT_MS = 45_000;
const CONNECT_TIMEOUT_MS = 8_000;

export type InspectServeTarget = (
  options: CliStartDaemonServerOptions,
  attempt: {
    readonly signal: AbortSignal;
    readonly launched?: LaunchedDaemon;
  },
) => Promise<DaemonState | undefined>;

type LaunchedDaemon = NonNullable<
  NonNullable<Parameters<typeof inspectServeTarget>[1]>["launched"]
>;

interface Launch {
  readonly daemon?: LaunchedDaemon;
  readonly diagnosticsFilePath?: string;
  readonly cleanupUnconfirmed: boolean;
}

interface LaunchMessage {
  readonly ready?: boolean;
  readonly pidToken?: string;
  readonly cleanupUnconfirmed?: boolean;
  readonly diagnosticsFilePath?: string;
}

function launch(signal: AbortSignal): Promise<Launch> {
  // The terminal owns an access connection, not the daemon's signal group.
  const child = spawn(
    process.execPath,
    [...process.execArgv, ...process.argv.slice(1)],
    {
      detached: true,
      windowsHide: true,
      env: {
        ...process.env,
        OHBABY_SHARED_DAEMON: "1",
        OHBABY_NO_UPDATE_CHECK: "1",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let error = "";
  let refusal: StartupFailure | undefined;
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    error = (error + text).slice(-4096);
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    // Stop listening on every outcome. The service itself keeps running and
    // exits on its own when nobody uses it.
    const finish = (failure?: unknown, launched?: Launch): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", expire);
      child.stderr?.destroy();
      if (child.connected) child.disconnect();
      child.unref();
      if (launched) {
        // Preserve startup notices from the service that owns the proxy.
        if (error) process.stderr.write(error);
        resolve(launched);
      } else {
        reject(failure instanceof Error ? failure : new Error(String(failure)));
      }
    };
    const expire = (): void => {
      finish(signal.reason);
    };
    signal.addEventListener("abort", expire, { once: true });
    if (signal.aborted) expire();
    child.on("message", (message: LaunchMessage) => {
      refusal ??= readStartupFailure(message);
      if (!message.ready) return;
      const { pid } = child;
      const { pidToken: token } = message;
      finish(undefined, {
        cleanupUnconfirmed: message.cleanupUnconfirmed === true,
        diagnosticsFilePath: message.diagnosticsFilePath,
        ...(pid !== undefined && token
          ? {
              daemon: {
                pid,
                token,
                isRunning: (): boolean =>
                  child.exitCode === null && child.signalCode === null,
              },
            }
          : {}),
      });
    });
    child.once("error", finish);
    // Unlike "exit", this waits for stderr and a refusal still in the pipe.
    child.once("close", (code) => {
      const failure = new Error(
        error.trim() || "The ohbaby service exited during startup.",
      );
      finish(
        Object.assign(
          failure,
          refusal,
          code === EXIT_CODES.databaseNewer
            ? { code: "DATABASE_NEWER_THAN_PROGRAM" }
            : {},
        ),
      );
    });
  });
}

/**
 * Checks, launches and attaches within one deadline. When it passes, only this
 * attempt ends: nothing is stopped, and late replies cannot open the browser.
 */
export async function startServeForeground(
  options: CliStartDaemonServerOptions,
  version: string,
  inspect: InspectServeTarget,
  timeoutMs = STARTUP_TIMEOUT_MS,
): Promise<CliRunningDaemonServer> {
  const attempt = new AbortController();
  const timer = setTimeout(() => {
    attempt.abort(
      Object.assign(
        new Error(
          `The ohbaby service was not ready within ${String(timeoutMs / 1000)} seconds.`,
        ),
        { startupReason: "timeout" } satisfies StartupFailure,
      ),
    );
  }, timeoutMs);
  try {
    return await Promise.race([
      connect(options, version, inspect, attempt.signal),
      // A stuck file or process query must not outlast the deadline either.
      new Promise<never>((_resolve, reject) => {
        attempt.signal.addEventListener(
          "abort",
          () => {
            reject(attempt.signal.reason as Error);
          },
          { once: true },
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(
  options: CliStartDaemonServerOptions,
  version: string,
  inspect: InspectServeTarget,
  signal: AbortSignal,
): Promise<CliRunningDaemonServer> {
  let state = await inspect(options, { signal });
  signal.throwIfAborted();
  let launched: Launch | undefined;
  if (!state) {
    let failure: unknown;
    try {
      launched = await launch(signal);
    } catch (error) {
      signal.throwIfAborted();
      if ((error as { code?: unknown }).code === "DATABASE_NEWER_THAN_PROGRAM")
        throw error;
      failure = error;
    }
    // Concurrent launchers compete for the existing PID lock. Only the daemon
    // can then select which command remains attached.
    state = await inspect(options, { signal, launched: launched?.daemon });
    if (!state)
      throw failure instanceof Error
        ? failure
        : new Error("Cannot verify the started ohbaby daemon.");
  }
  // Another launcher may have won the lock after our child was spawned.
  const reused =
    !launched?.daemon ||
    launched.daemon.pid !== state.pid ||
    launched.daemon.token !== state.pidToken;
  const target = state.packageVersion;
  if (
    !state.shared ||
    !target ||
    !semver.valid(target) ||
    !semver.valid(version) ||
    (target !== version && !semver.gt(target, version)) ||
    !state.pidToken ||
    !state.authToken ||
    !state.host ||
    !state.port
  ) {
    throw new Error(
      `Cannot open Web with CLI ${version} and daemon ${target ?? "unknown"}. Check active work, then run ohbaby serve stop before restarting the service.`,
    );
  }
  const endpoint = new URL(
    `http://${state.host.includes(":") && !state.host.startsWith("[") ? `[${state.host}]` : state.host}:${String(state.port)}`,
  );
  // Wildcard addresses bind listeners but cannot be dialled on Windows.
  if (endpoint.hostname === "0.0.0.0") endpoint.hostname = "127.0.0.1";
  if (endpoint.hostname === "[::]") endpoint.hostname = "[::1]";
  const scopeRoot = await realpath(process.cwd());
  signal.throwIfAborted();
  const controller = new AbortController();
  const expire = (): void => {
    controller.abort(signal.reason);
  };
  signal.addEventListener("abort", expire, { once: true });
  const key = randomBytes(32).toString("hex");
  const headers = {
    authorization: `Bearer ${state.authToken}`,
    "content-type": "application/json",
  };
  const body = JSON.stringify({
    protocol: 1,
    key,
    role: "foreground",
    pidToken: state.pidToken,
    packageVersion: target,
  });
  const timer = setTimeout(() => {
    controller.abort(
      new Error("The ohbaby service did not answer the connection in time."),
    );
  }, CONNECT_TIMEOUT_MS);
  const stop = (): Promise<void> => {
    controller.abort();
    return Promise.resolve();
  };
  const common = {
    host: state.host,
    port: state.port,
    scopeRoot,
    stop,
    reused,
    ...(reused
      ? {}
      : {
          diagnosticsFilePath: launched?.diagnosticsFilePath,
          cleanupUnconfirmed: launched?.cleanupUnconfirmed,
        }),
  };
  try {
    const response = await fetch(new URL("/api/service/attach", endpoint), {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
      redirect: "error",
    });
    if (response.status === 409) {
      const info = (await response.json()) as {
        alreadyRunning?: boolean;
        protocol?: number;
        packageVersion?: string;
      };
      if (
        info.alreadyRunning &&
        info.protocol === 1 &&
        info.packageVersion === target
      ) {
        return { ...common, url: endpoint.origin, foreground: "duplicate" };
      }
    }
    if (!response.ok || !response.body)
      throw new Error(
        `Cannot verify foreground access for CLI ${version} and daemon ${target}. Check ohbaby serve status.`,
      );
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let data = "";
    while (!data.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done || data.length > 4096)
        throw new Error("Invalid daemon handshake.");
      data += chunk.value;
    }
    const hello = JSON.parse(data.split("\n")[0]) as {
      ok?: boolean;
      packageVersion?: string;
      protocol?: number;
    };
    if (!hello.ok || hello.packageVersion !== target || hello.protocol !== 1)
      throw new Error("Incompatible daemon foreground protocol.");
    // An older CLI only owns the foreground connection. The newer Web client
    // reads #directory and opens the workspace using its own API.
    if (reused && target === version) {
      const opened = await fetch(new URL("/v1/scopes/open", endpoint), {
        method: "POST",
        headers,
        body: JSON.stringify({ directory: scopeRoot }),
        signal: controller.signal,
        redirect: "error",
      });
      if (!opened.ok)
        throw new Error("Could not open this workspace in the running daemon.");
      await opened.body?.cancel();
    }
    signal.throwIfAborted();
    endpoint.hash = new URLSearchParams({ directory: scopeRoot }).toString();
    const release = (): void => {
      controller.abort();
    };
    process.once("SIGINT", release);
    process.once("SIGTERM", release);
    const closed = (async (): Promise<void> => {
      try {
        while (!(await reader.read()).done) {
          /* keep the control stream alive */
        }
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {
        process.off("SIGINT", release);
        process.off("SIGTERM", release);
      }
    })();
    return {
      ...common,
      foreground: "acquired",
      url: endpoint.toString(),
      waitUntilClosed: () => closed,
    };
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
