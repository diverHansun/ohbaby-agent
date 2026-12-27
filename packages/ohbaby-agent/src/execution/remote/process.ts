import {
  gitMetadataCommand,
  gitMetadataResult,
  metadataLimit,
  metadataTimeout,
} from "../git-metadata.js";
import type { RemoteBinding } from "./environment.js";
import type {
  PreparedCommand,
  ProcessCleanup,
  ProcessEvents,
  ProcessHandle,
  StopResult,
  WorkspaceProcess,
} from "../types.js";
import { ExecError, type ExecClient } from "./client.js";

// Stopping a job and draining its final output have separate deadlines.
const STOP_WAIT_MS = 1_200;
const CLOSE_WAIT_MS = 5_000;

type Client = Pick<ExecClient, "request"> & {
  readonly info: Pick<ExecClient["info"], "shellPath" | "platform">;
};

type Binding = Pick<
  RemoteBinding,
  "root" | "rootFor" | "revoked" | "check" | "handoffShell"
>;

export function remoteProcess(
  client: Client,
  binding: Binding,
): WorkspaceProcess {
  return {
    shellPath: client.info.shellPath,
    executable: async (path): Promise<boolean> => {
      const result = await readMetadata(client, binding, {
        cwd: binding.root,
        file: "/bin/test",
        args: ["-x", path],
        env: {},
      });
      if (
        result.stdout ||
        result.stderr ||
        (result.code !== 0 && result.code !== 1)
      )
        throw new Error("Remote executable check failed");
      return result.code === 0;
    },
    searchPath: async (): Promise<string | undefined> => {
      if (client.info.platform === "win32") return undefined;
      try {
        const { code, stdout, stderr } = await readMetadata(client, binding, {
          cwd: binding.root,
          file: "/usr/bin/printenv",
          args: ["PATH"],
          env: {},
        });
        if (code === 0 && !stderr && /^[^\r\n\0\uFFFD]*\n$/u.test(stdout))
          return stdout.slice(0, -1);
      } catch {
        /* Unknown program resolution is never reusable. */
      }
      return undefined;
    },
    readGit: async (query): Promise<readonly string[]> => {
      const command = gitMetadataCommand(query);
      // The executor inherits its own environment. Look only for overrides
      // that the restricted probe would mask or that could launch a helper.
      // BSD printenv accepts just one name. Never return values in the facts.
      if (query.args[1] === "--show-toplevel") {
        const keys = Object.keys(command.env).filter(
          (key) => command.env[key] === undefined,
        );
        if (["diff", "log", "show", "commit"].includes(query.operation ?? ""))
          keys.push("GIT_EXTERNAL_DIFF");
        if (query.operation === "push")
          keys.push(
            "GIT_SSH",
            "GIT_SSH_COMMAND",
            "GIT_ASKPASS",
            "GIT_PROXY_COMMAND",
          );
        // Ten concurrent checks at the default scheduler limit should still
        // leave space for file requests on the 32-slot connection.
        const batchSize = 3;
        for (let i = 0; i < keys.length; i += batchSize) {
          const absent = await Promise.all(
            keys.slice(i, i + batchSize).map(async (key): Promise<boolean> => {
              const r = await readMetadata(client, binding, {
                cwd: binding.root,
                file: "/usr/bin/printenv",
                args: [key],
                env: {},
              });
              return r.code === 1 && !r.stderr && !r.stdout;
            }),
          );
          if (!absent.every(Boolean))
            throw new Error("Unverified Git environment");
        }
      }
      // This command has already passed gitMetadataCommand's restricted argv check.
      const result = await readMetadata(
        client,
        binding.handoffShell
          ? { ...binding, root: command.cwd, rootFor: undefined }
          : binding,
        command,
      );
      return gitMetadataResult(
        query,
        result.code,
        result.stdout,
        result.stderr,
      );
    },
    spawn: (input, approval): ProcessHandle => {
      if (!binding.handoffShell) return spawn(client, binding, input);
      if (
        !approval ||
        input.file !== client.info.shellPath ||
        (approval.externalCwd !== undefined &&
          approval.externalCwd !== input.cwd)
      )
        throw new Error("Approved Shell directory changed");
      binding.handoffShell();
      return spawn(
        client,
        {
          ...binding,
          ...(approval.externalCwd && {
            root: approval.externalCwd,
            rootFor: undefined,
          }),
          check: () => {
            binding.check?.();
            approval.check();
          },
        },
        input,
      );
    },
  };
}

function spawn(
  client: Client,
  { root, rootFor, revoked, check }: Binding,
  input: PreparedCommand,
): ProcessHandle {
  const command = {
    root: rootFor?.(input.cwd) ?? root,
    file: input.file,
    args: [...input.args],
    cwd: input.cwd,
    env: Object.fromEntries(
      Object.entries(input.env).map(([key, value]) => [key, value ?? null]),
    ),
  };
  const controller = new AbortController();
  let observer: ProcessEvents | undefined;
  let exitCode: number | null = null;
  let signal: string | null = null;
  let outputComplete: boolean | undefined;
  let discardOutput = false;
  let closed = false;
  let cleanup: StopResult | undefined;
  let closeTimer: NodeJS.Timeout | undefined;
  let stopping: Promise<StopResult> | undefined;
  let settleStop: ((result: StopResult) => void) | undefined;

  function notify(callback: (events: ProcessEvents) => void): void {
    if (!observer) return;
    try {
      callback(observer);
    } catch {
      // An observer cannot veto process cleanup or throw from a timer.
    }
  }

  function close(info: ProcessCleanup, refused = false): void {
    closed = true;
    notify((events) => {
      events.close(exitCode, signal, {
        ...info,
        outputComplete: !discardOutput && outputComplete === true,
        outcomeUnknown: !refused && exitCode === null && signal === null,
      });
    });
  }

  function waitForClose(): void {
    // The client still owns the request after the caller's wait expires.
    closeTimer ??= setTimeout(() => {
      close({ cleanup: "unconfirmed", pending: true });
    }, CLOSE_WAIT_MS);
    closeTimer.unref();
  }

  function finish(info: ProcessCleanup, refused = false): void {
    clearTimeout(closeTimer);
    cleanup = { status: info.cleanup };
    settleStop?.(cleanup);
    if (!closed) close(info, refused);
    else {
      notify((events) => {
        events.cleanup?.(info);
      });
    }
  }

  function stop(): Promise<StopResult> {
    if (cleanup) return Promise.resolve(cleanup);
    if (!observer) {
      cleanup = { status: "confirmed" };
      return Promise.resolve(cleanup);
    }
    if (stopping) return stopping;
    stopping = new Promise<StopResult>((resolve) => {
      const timer = setTimeout(() => {
        resolve({ status: "unconfirmed", reason: "observation-expired" });
      }, STOP_WAIT_MS);
      timer.unref();
      settleStop = (result): void => {
        clearTimeout(timer);
        resolve(result);
      };
    });
    waitForClose();
    controller.abort();
    return stopping;
  }

  // Client validation guarantees the payload types and event order.
  function onEvent(kind: string, data: Record<string, unknown>): void {
    if (closed) return;
    closeTimer?.refresh();
    switch (kind) {
      case "stdout":
      case "stderr":
        if (discardOutput) return;
        try {
          observer?.[kind](Buffer.from(data.base64 as string, "base64"));
        } catch (error) {
          discardOutput = true;
          void stop();
          notify((events) => {
            events.error(
              error instanceof Error ? error : new Error(String(error)),
              kind,
            );
          });
        }
        break;
      case "exit":
        exitCode = data.exitCode as number | null;
        signal = data.signal as string | null;
        waitForClose();
        notify((events) => {
          events.exit(exitCode, signal);
        });
        break;
      case "outputClosed":
        // A command can close both pipes and keep running.
        outputComplete = data.outputComplete === true;
        break;
    }
  }

  async function run(): Promise<void> {
    let result: Record<string, unknown>;
    try {
      result = await client.request("exec", command, {
        signal: controller.signal,
        revoked,
        check,
        onEvent,
      });
    } catch (error) {
      if (error instanceof ExecError && error.outcomeUnknown) {
        finish({ cleanup: "unconfirmed", delivery: "disconnected" });
      } else {
        const cancelled =
          controller.signal.aborted &&
          error instanceof ExecError &&
          error.code === "CANCELLED";
        if (!closed && !cancelled) {
          notify((events) => {
            events.error(
              error instanceof Error ? error : new Error(String(error)),
              "spawn",
            );
          });
        }
        finish(
          {
            cleanup: "confirmed",
            delivery: !(error instanceof ExecError && error.sent)
              ? "not-sent"
              : cancelled
                ? undefined
                : "rejected",
          },
          true,
        );
      }
      return;
    }
    finish({
      cleanup: result.cleanup as ProcessCleanup["cleanup"],
      terminatedChildren: result.terminatedChildren as boolean,
    });
  }

  return {
    get outputComplete(): boolean | undefined {
      return discardOutput ? false : outputComplete;
    },
    observe(events): void {
      if (observer) throw new Error("Process already has an observer");
      for (const key of [
        "stdout",
        "stderr",
        "error",
        "exit",
        "close",
      ] as const) {
        if (typeof events[key] !== "function")
          throw new TypeError("Invalid process observer");
      }
      observer = events;
      if (cleanup) close({ cleanup: cleanup.status }, true);
      else void run();
    },
    closeOutput(): void {
      if (outputComplete === undefined) discardOutput = true;
    },
    stop,
    probeTree: () => (cleanup?.status === "confirmed" ? "stopped" : "unknown"),
  };
}

// Only fixed metadata operations use this private entry. The normal shell
// process, approval and launch path is unchanged.
async function readMetadata(
  client: Client,
  binding: Binding,
  command: PreparedCommand,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawn(client, binding, command);
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let remaining = metadataLimit;
    const timer = setTimeout(fail, metadataTimeout);
    function fail(): void {
      clearTimeout(timer);
      void child.stop();
      reject(new Error("Remote metadata query failed"));
    }
    function collect(list: Buffer[], chunk: Uint8Array): void {
      remaining -= chunk.length;
      if (remaining < 0) fail();
      else list.push(Buffer.from(chunk));
    }
    child.observe({
      stdout: (chunk) => {
        collect(out, chunk);
      },
      stderr: (chunk) => {
        collect(err, chunk);
      },
      exit: () => {
        /* Wait for the final cleanup receipt. */
      },
      error: fail,
      close: (code, signal, info) => {
        clearTimeout(timer);
        if (
          code === null ||
          signal ||
          info?.cleanup !== "confirmed" ||
          !info.outputComplete ||
          info.terminatedChildren ||
          info.outcomeUnknown
        ) {
          fail();
          return;
        }
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      },
    });
  });
}
