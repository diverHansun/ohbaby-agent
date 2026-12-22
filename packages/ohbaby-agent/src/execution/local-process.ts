import {
  spawn,
  type ChildProcess,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";
import {
  killTree,
  manageWithWindowsJob,
  probeProcessTree,
} from "../shell/process.js";
import { sessionGitEnvironment } from "../paths/default-directory.js";
import { loadWindowsJobApi } from "../shell/windows-job.js";
import { readProcessIdentity } from "../shell/process-identity.js";
import type {
  PreparedCommand,
  ProcessEvents,
  ProcessHandle,
  StopResult,
} from "./types.js";

export function localSpawnOptions(
  input: PreparedCommand,
): SpawnOptionsWithoutStdio {
  return {
    cwd: input.cwd,
    env: sessionGitEnvironment(input.cwd, input.env),
    detached: process.platform !== "win32",
    windowsHide: true,
  };
}

export function spawnLocalProcess(input: PreparedCommand): ProcessHandle {
  if (process.platform === "win32") loadWindowsJobApi();
  const child = spawn(input.file, input.args, localSpawnOptions(input));
  manageWithWindowsJob(child);
  return localProcessHandle(child);
}

export function localProcessHandle(child: ChildProcess): ProcessHandle {
  const { pid } = child;
  let spawnFailed = false;
  let observer: ProcessEvents | undefined;
  const pending: ((events: ProcessEvents) => void)[] = [];
  function emit(event: (events: ProcessEvents) => void): void {
    if (observer) event(observer);
    else pending.push(event);
  }
  let exited = false;
  let terminationSucceeded = false;
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream]?.on("data", (chunk: Buffer) => {
      emit((events) => {
        events[stream](chunk);
      });
    });
    child[stream]?.on("error", (error) => {
      emit((events) => {
        events.error(error, stream);
      });
    });
  }
  child.once("error", (error) => {
    // Only the local launcher can prove that Node failed before creating a process.
    spawnFailed = pid === undefined;
    emit((events) => {
      events.error(error, "spawn");
    });
  });
  child.once("exit", (code, signal) => {
    exited = true;
    emit((events) => {
      events.exit(code, signal);
    });
  });
  child.once("close", (code, signal) => {
    emit((events) => {
      events.close(code, signal);
    });
  });
  child.stdin?.on("error", (error) => {
    emit((events) => {
      events.error(error, "stdin");
    });
  });
  try {
    child.stdin?.end();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    emit((events) => {
      events.error(failure, "stdin");
    });
  }
  return {
    local:
      pid === undefined
        ? undefined
        : {
            pid,
            pgid: process.platform === "win32" ? null : pid,
            readIdentity: () => readProcessIdentity(pid),
          },
    observe(events): void {
      if (observer) throw new Error("Process already has an observer");
      observer = events;
      for (const event of pending.splice(0)) event(events);
    },
    closeOutput(): void {
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
    async stop(): Promise<StopResult> {
      if (spawnFailed) return { status: "confirmed" };
      const cleanup: { terminatedChildren?: true } = {};
      const result = await killTree(child, {
        exited: () => exited,
        onSignal: () => {
          if (exited) cleanup.terminatedChildren = true;
        },
      });
      terminationSucceeded = result.terminationSucceeded === true;
      return { ...result, ...cleanup };
    },
    probeTree: () =>
      spawnFailed
        ? "stopped"
        : probeProcessTree(child, {
            exited: () => exited,
            terminationSucceeded,
          }),
  };
}
