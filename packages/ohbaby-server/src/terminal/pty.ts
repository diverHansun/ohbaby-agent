import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { IPty } from "@lydell/node-pty";
import { unpackedPath } from "ohbaby-agent";
import { ensureMacosSessionSupport } from "./macos-session.js";
import { shellLaunchCandidates, type ShellLaunch } from "./shell-launch.js";
import {
  collectTerminalProcesses,
  readProcessTable,
  readProcessTableSync,
  signalTerminalProcess,
  sameProcess,
  type TerminalProcess,
} from "./process-tree.js";
import {
  ensureWindowsProcessSupport,
  observeWindowsShell,
  type WindowsProcesses,
} from "./windows-processes.js";

export interface TerminalPty {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): {
    dispose(): void;
  };
  inspectChildren(): Promise<readonly { pid: number; name: string }[]>;
  terminate(): Promise<void>;
}

interface Exit {
  exitCode: number;
  signal?: number;
}
interface Disposable {
  dispose(): void;
}
type NodePty = typeof import("@lydell/node-pty");
// Private to node-pty, which never closes the input pipe and leaves the worker
// running when a Windows shell exits by itself. Calling kill() after that exit
// would signal stale PIDs, so release them directly.
interface WindowsPtyAgent {
  inSocket?: { destroy(): void };
  _conoutSocketWorker?: { dispose(): void };
}
let nativeModule: Promise<NodePty> | undefined;

// node-pty finds its helper program and worker scripts next to its own code,
// so in a packaged app all of it has to load from outside the archive.
async function loadNodePty(): Promise<NodePty> {
  const file = createRequire(import.meta.url).resolve("@lydell/node-pty");
  const real = unpackedPath(file);
  return real === file
    ? import("@lydell/node-pty")
    : ((await import(pathToFileURL(real).href)) as NodePty);
}

class NativeTerminalPty implements TerminalPty {
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: Exit) => void>();
  private readonly dataSubscription: Disposable;
  private readonly exitSubscription: Disposable;
  private exit: Exit | undefined;
  private root: TerminalProcess | undefined;
  private members: TerminalProcess[] = [];
  private paused = false;
  private cleanup: Promise<void> | undefined;
  private sessionSealed = false;
  private windowsProcesses: WindowsProcesses | undefined;
  private readonly windowsAgent: WindowsPtyAgent | undefined;
  // Output that arrives while a Windows shell is still being registered.
  private early: string[] | undefined;

  constructor(private readonly native: IPty) {
    if (process.platform === "win32") {
      this.early = [];
      this.windowsAgent = (native as { _agent?: WindowsPtyAgent })._agent;
    }
    this.dataSubscription = native.onData((data) => {
      this.early?.push(data);
      // A listener installed at the SSH handshake boundary starts on the next chunk.
      for (const listener of [...this.dataListeners]) listener(data);
    });
    this.exitSubscription = native.onExit((event) => {
      if (this.exit) return;
      this.exit = event;
      this.dataSubscription.dispose();
      this.exitSubscription.dispose();
      // The output socket has closed, so its worker has nothing left to deliver.
      this.windowsAgent?._conoutSocketWorker?.dispose();
      // An untracked shell was already refused, so no later close releases this.
      if (!this.windowsProcesses) this.windowsAgent?.inSocket?.destroy();
      this.dataListeners.clear();
      for (const listener of this.exitListeners) listener(event);
      this.exitListeners.clear();
    });
    if (process.platform !== "win32") {
      // Capture before yielding: the numeric PID alone cannot authorize later signals.
      // An unavailable process table remains a retryable inspection/cleanup error.
      try {
        this.root = readProcessTableSync().find(({ pid }) => pid === this.pid);
      } catch {
        /* inspectChildren/terminate retries */
      }
    }
  }

  /** Windows publishes the PID after spawn, so do not cache it. */
  get pid(): number {
    return this.native.pid;
  }

  /** Finish before any input reaches the shell, so user commands are counted. */
  async observeWindows(): Promise<void> {
    this.windowsProcesses = await observeWindowsShell(
      this.native,
      () => this.exit !== undefined,
    );
  }

  write(data: string): void {
    this.native.write(data);
  }
  resize(cols: number, rows: number): void {
    this.native.resize(cols, rows);
  }
  pause(): void {
    if (!this.exit) {
      this.paused = true;
      this.native.pause();
    }
  }
  resume(): void {
    if (this.paused) {
      this.paused = false;
      this.native.resume();
    }
  }
  onData(listener: (data: string) => void): Disposable {
    if (!this.exit) this.dataListeners.add(listener);
    const early = this.early;
    this.early = undefined;
    let disposed = false;
    if (early?.length)
      queueMicrotask(() => {
        for (const data of early) if (!disposed) listener(data);
      });
    return {
      dispose: (): void => {
        disposed = true;
        this.dataListeners.delete(listener);
      },
    };
  }
  onExit(listener: (event: Exit) => void): Disposable {
    this.exitListeners.add(listener);
    const exit = this.exit;
    if (exit)
      queueMicrotask(() => {
        if (this.exitListeners.delete(listener)) listener(exit);
      });
    return {
      dispose: (): void => {
        this.exitListeners.delete(listener);
      },
    };
  }

  private capture(rows: TerminalProcess[]): TerminalProcess[] {
    const currentRoot = rows.find(({ pid }) => pid === this.pid);
    if (!this.root && !this.exit) this.root = currentRoot;
    if (this.root && currentRoot && !sameProcess(this.root, currentRoot))
      this.sessionSealed = true;
    if (!this.root && !this.exit)
      throw new Error(`Cannot identify terminal shell ${String(this.pid)}`);
    this.members = collectTerminalProcesses(
      rows,
      this.root,
      this.members,
      this.pid,
      !this.sessionSealed,
    );
    return this.members;
  }
  private async inspectProcesses(): Promise<TerminalProcess[]> {
    let rows = await readProcessTable();
    let members = this.capture(rows);
    if (
      this.exit &&
      !this.sessionSealed &&
      !rows.some((row) => row.sessionId === this.pid)
    ) {
      // ps and getsid are separate observations: a departing member can fork a
      // successor absent from the first PID list. Re-scan before sealing empty.
      rows = await readProcessTable();
      members = this.capture(rows);
      if (!rows.some((row) => row.sessionId === this.pid))
        this.sessionSealed = true;
    }
    return members;
  }
  async inspectChildren(): Promise<readonly { pid: number; name: string }[]> {
    if (process.platform === "win32") return [];
    return (await this.inspectProcesses())
      .filter((member) => member.pid !== this.pid)
      .map(({ pid, name }) => ({ pid, name }));
  }

  terminate(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    const cleanup = this.close();
    this.cleanup = cleanup;
    void cleanup.catch(() => {
      this.cleanup = undefined;
    });
    return cleanup;
  }

  private async waitForMembers(deadline: number): Promise<TerminalProcess[]> {
    let members = await this.inspectProcesses();
    while ((members.length > 0 || !this.exit) && Date.now() < deadline) {
      await delay(Math.min(25, Math.max(1, deadline - Date.now())));
      members = await this.inspectProcesses();
    }
    return members;
  }
  private async closeWindows(): Promise<void> {
    // Closing the pseudoconsole ends the programs attached to it. Windows
    // node-pty rejects signal arguments.
    if (!this.exit) this.native.kill();
    const deadline = Date.now() + 3000;
    const processes = this.windowsProcesses;
    while (
      (!this.exit || (processes && processes.activeProcesses() !== 0)) &&
      Date.now() < deadline
    )
      await delay(25);
    if (!this.exit)
      throw new Error(`Terminal shell ${String(this.pid)} did not exit`);
    // The shell's exit says nothing about its children. Survivors may be
    // detached or windowed programs, so report them instead of ending them.
    const active = processes?.activeProcesses();
    if (active === undefined)
      throw new Error("Terminal cleanup unconfirmed: cannot count processes");
    if (active > 0)
      throw new Error(
        `Terminal cleanup unconfirmed: ${String(active)} process(es) started here are still running`,
      );
    // Closing the input may end programs still attached to the console, so it
    // waits until none are counted.
    this.windowsAgent?.inSocket?.destroy();
    processes?.close();
  }
  private async close(): Promise<void> {
    this.resume();
    if (process.platform === "win32") {
      await this.closeWindows();
      return;
    }
    const captured = await this.inspectProcesses();
    const root = captured.find((member) => member.pid === this.pid);
    if (root) signalTerminalProcess(root, "SIGHUP");
    let survivors = await this.waitForMembers(Date.now() + 2000);
    const signalErrors: unknown[] = [];
    for (const member of [...survivors].reverse()) {
      try {
        signalTerminalProcess(member, "SIGKILL");
      } catch (error) {
        signalErrors.push(error);
      }
    }
    survivors = await this.waitForMembers(Date.now() + 1000);
    if (survivors.length || !this.exit) {
      throw new AggregateError(
        signalErrors,
        `Terminal cleanup failed; surviving pids: ${survivors.map((member) => member.pid).join(", ") || String(this.pid)}`,
      );
    }
  }
}

function findExecutable(
  file: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const windows = process.platform === "win32";
  // Spreading process.env loses Windows' case-insensitive property access.
  // Read Path/PATH alike without adding a duplicate key to the child environment.
  const pathEnv =
    env.PATH ??
    (windows
      ? Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1]
      : undefined);
  const candidates = isAbsolute(file)
    ? [file]
    : (pathEnv ?? "")
        .split(delimiter)
        // Check before joining: "C:" is relative, but join makes it "C:\\".
        .filter((path) => !windows || isAbsolute(path))
        .map((path) => join(path, file));
  return candidates.find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

export async function createTerminalPty(options: {
  directory: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ pty: TerminalPty; shell: string }> {
  for (const launch of shellLaunchCandidates(options.directory, options.env)) {
    const path = findExecutable(launch.file, launch.env);
    if (!path) continue;
    // Windows node-pty skips the last PATH entry when given a bare name.
    const file = process.platform === "win32" ? path : launch.file;
    return {
      pty: await spawnTerminalPty({ ...launch, file }, options),
      shell: basename(file).replace(/\.exe$/i, ""),
    };
  }
  throw new Error("No executable terminal shell found");
}

// A prepared SSH launch uses the same process tracking and teardown as a local shell.
export async function spawnTerminalPty(
  launch: ShellLaunch,
  options: { cols: number; rows: number },
): Promise<TerminalPty> {
  if (!["darwin", "linux", "win32"].includes(process.platform))
    throw new Error("Terminal is unsupported on this platform");
  // Cache the rejected promise as well: a missing native binary must not break serve startup.
  nativeModule ??= loadNodePty();
  const nodePty = await nativeModule;
  if (process.platform === "darwin") await ensureMacosSessionSupport();
  // Verify the session columns before creating a shell we could not clean up.
  if (process.platform === "linux") await readProcessTable();
  if (process.platform === "win32") ensureWindowsProcessSupport();
  // SSH passes a bare name, which Windows node-pty misses in the last PATH entry.
  const file =
    process.platform === "win32" && !isAbsolute(launch.file)
      ? findExecutable(launch.file, launch.env)
      : launch.file;
  if (!file) throw new Error(`${launch.file} was not found in PATH`);
  const native = nodePty.spawn(file, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    cols: options.cols,
    rows: options.rows,
    name: "xterm-256color",
    // ConPTY always uses UTF-8. node-pty warns on stderr for any explicit encoding.
    ...(process.platform !== "win32" && { encoding: "utf8" }),
  });
  const pty = new NativeTerminalPty(native);
  if (process.platform === "win32") {
    try {
      await pty.observeWindows();
    } catch (error) {
      // Still untracked, so this always rejects. Report why tracking failed.
      await pty.terminate().catch(() => undefined);
      throw error;
    }
  }
  return pty;
}
