import { spawn } from "node:child_process";
import {
  killTree,
  manageWithWindowsJob,
  probeProcessTree,
} from "../shell/process.js";
import { loadWindowsJobApi } from "../shell/windows-job.js";
import { readProcessIdentity } from "../shell/process-identity.js";
import type {
  PreparedCommand,
  ProcessEvents,
  ProcessHandle,
  StopResult,
} from "./types.js";

export function spawnLocalProcess(input: PreparedCommand): ProcessHandle {
  if (process.platform === "win32") loadWindowsJobApi();
  const child = spawn(input.file, input.args, {
    cwd: input.cwd,
    env: input.env,
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  manageWithWindowsJob(child);
  const { pid } = child;
  let observer: ProcessEvents | undefined;
  const pending: ((events: ProcessEvents) => void)[] = [];
  function emit(event: (events: ProcessEvents) => void): void {
    if (observer) event(observer);
    else pending.push(event);
  }
  let exited = false;
  let terminationSucceeded = false;
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].on("data", (chunk: Buffer) => {
      emit((events) => {
        events[stream](chunk);
      });
    });
    child[stream].on("error", (error) => {
      emit((events) => {
        events.error(error, stream);
      });
    });
  }
  child.once("error", (error) => {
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
  child.stdin.on("error", (error) => {
    emit((events) => {
      events.error(error, "stdin");
    });
  });
  try {
    child.stdin.end();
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
      child.stdout.destroy();
      child.stderr.destroy();
    },
    async stop(): Promise<StopResult> {
      const result = await killTree(child);
      terminationSucceeded = result.terminationSucceeded === true;
      return result;
    },
    probeTree: () =>
      probeProcessTree(child, { exited: () => exited, terminationSucceeded }),
  };
}
