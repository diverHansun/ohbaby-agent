import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalPty } from "./pty.js";

let active: number | undefined;
let emitData: (data: string) => void;
let emitExit: () => void;
const close = vi.fn();
const kill = vi.fn();
const destroyInput = vi.fn();
const disposeWorker = vi.fn();
const spawn = vi.fn();
const ensureWindowsProcessSupport = vi.fn();
const observeWindowsShell = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "win32" } }),
  );
  active = 1;
  const dispose = (): void => undefined;
  spawn.mockImplementation(() => ({
    pid: 321,
    kill,
    _agent: {
      inSocket: { destroy: destroyInput },
      _conoutSocketWorker: { dispose: disposeWorker },
    },
    onData: (listener: typeof emitData): { dispose(): void } => {
      emitData = listener;
      return { dispose };
    },
    onExit: (
      listener: (event: { exitCode: number }) => void,
    ): { dispose(): void } => {
      emitExit = (): void => {
        listener({ exitCode: 0 });
      };
      return { dispose };
    },
  }));
  observeWindowsShell.mockResolvedValue({
    activeProcesses: () => active,
    close,
  });
  vi.doMock("@lydell/node-pty", () => ({ spawn }));
  vi.doMock("./windows-processes.js", () => ({
    ensureWindowsProcessSupport,
    observeWindowsShell,
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.doUnmock("@lydell/node-pty");
  vi.doUnmock("./windows-processes.js");
  vi.resetModules();
  vi.resetAllMocks();
});

async function open(): Promise<TerminalPty> {
  const { spawnTerminalPty } = await import("./pty.js");
  return spawnTerminalPty(
    // Absolute under both Windows and POSIX path rules.
    { file: "/pwsh.exe", args: [], cwd: "C:\\work", env: {} },
    { cols: 80, rows: 24 },
  );
}

it("confirms cleanup only after the shell exits and its processes are gone", async () => {
  const pty = await open();
  const settled = vi.fn();
  const done = pty.terminate().then(settled);
  // Windows node-pty throws on a signal argument.
  expect(kill.mock.calls).toEqual([[]]);
  // Output may still arrive until node-pty reports the exit.
  expect(disposeWorker).not.toHaveBeenCalled();
  emitExit();
  await vi.advanceTimersByTimeAsync(500);
  expect(settled).not.toHaveBeenCalled();
  expect(destroyInput).not.toHaveBeenCalled();
  active = 0;
  await vi.advanceTimersByTimeAsync(25);
  await done;
  expect(destroyInput).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it("reports survivors of a natural exit and lets a later attempt confirm", async () => {
  const pty = await open();
  emitExit();
  expect(disposeWorker).toHaveBeenCalledOnce();
  const failed = expect(pty.terminate()).rejects.toThrow(
    "1 process(es) started here are still running",
  );
  await vi.advanceTimersByTimeAsync(3100);
  await failed;
  expect(close).not.toHaveBeenCalled();
  // Closing the console input could end the survivor just reported.
  expect(destroyInput).not.toHaveBeenCalled();
  active = 0;
  await pty.terminate();
  expect(destroyInput).toHaveBeenCalledOnce();
  // The shell is gone, so its PID must not reach node-pty's kill path again.
  expect(kill).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("does not treat a failed count as an empty terminal", async () => {
  const pty = await open();
  active = undefined;
  emitExit();
  const failed = expect(pty.terminate()).rejects.toThrow("cannot count");
  await vi.advanceTimersByTimeAsync(3100);
  await failed;
  expect(destroyInput).not.toHaveBeenCalled();
});

it("still fails when the shell itself does not exit", async () => {
  const pty = await open();
  active = 0;
  const failed = expect(pty.terminate()).rejects.toThrow(
    "Terminal shell 321 did not exit",
  );
  await vi.advanceTimersByTimeAsync(3100);
  await failed;
});

it("keeps output that arrives while the shell is being registered", async () => {
  let registered: (value: unknown) => void = () => undefined;
  observeWindowsShell.mockReturnValue(
    new Promise((resolve) => {
      registered = resolve;
    }),
  );
  const opening = open();
  await vi.waitFor(() => {
    expect(observeWindowsShell).toHaveBeenCalled();
  });
  emitData("first");
  registered({ activeProcesses: () => active, close });
  const pty = await opening;
  const seen: string[] = [];
  pty.onData((data) => seen.push(data));
  await Promise.resolve();
  emitData("second");
  expect(seen).toEqual(["first", "second"]);
});

it("refuses a shell it cannot track, before or after spawning", async () => {
  observeWindowsShell.mockRejectedValueOnce(new Error("assignment denied"));
  const refused = expect(open()).rejects.toThrow("assignment denied");
  await vi.waitFor(() => {
    expect(kill).toHaveBeenCalledOnce();
  });
  await vi.advanceTimersByTimeAsync(3100);
  await refused;
  expect(destroyInput).not.toHaveBeenCalled();
  // No terminal was returned, so even a late exit must release the input.
  emitExit();
  expect(destroyInput).toHaveBeenCalledOnce();

  observeWindowsShell.mockImplementationOnce(() => {
    emitExit();
    return Promise.reject(new Error("exited during startup"));
  });
  await expect(open()).rejects.toThrow("exited during startup");
  expect(destroyInput).toHaveBeenCalledTimes(2);
  expect(kill).toHaveBeenCalledOnce();

  ensureWindowsProcessSupport.mockImplementation(() => {
    throw new Error("koffi missing");
  });
  spawn.mockClear();
  await expect(open()).rejects.toThrow("koffi missing");
  expect(spawn).not.toHaveBeenCalled();
});
