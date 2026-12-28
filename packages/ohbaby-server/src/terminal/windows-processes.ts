import { setTimeout as delay } from "node:timers/promises";
import { loadWindowsJobApi, observeWindowsTree } from "ohbaby-agent";

/** Counts what a shell started. It never ends a process, not even on close. */
export interface WindowsProcesses {
  /** Live processes, or undefined when the count is unavailable. */
  activeProcesses(): number | undefined;
  close(): void;
}

/** Check before spawning: never launch a shell whose cleanup cannot be verified. */
export function ensureWindowsProcessSupport(): void {
  const api = loadWindowsJobApi();
  if ("error" in api) throw new Error(api.error);
}

/**
 * Windows has no session IDs, and a console cannot be queried once its shell is
 * gone. A Job still counts the descendants then. Programs that leave the Job are
 * outside this evidence, like setsid on Unix.
 */
export async function observeWindowsShell(
  native: { readonly pid: number },
  exited: () => boolean,
): Promise<WindowsProcesses> {
  // ConPTY publishes the shell PID shortly after spawn returns.
  const deadline = Date.now() + 10_000;
  while (!native.pid && !exited() && Date.now() < deadline) await delay(5);
  // The PID of an exited shell may already name an unrelated process.
  if (exited()) throw new Error("Terminal shell exited during startup");
  if (!native.pid) throw new Error("Terminal shell did not report its PID");
  const observed = observeWindowsTree(native.pid);
  if (observed.kind === "unavailable")
    throw new Error(`Cannot track terminal processes: ${observed.reason}`);
  return observed.job;
}
