import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("@lydell/node-pty");
  vi.doUnmock("./macos-session.js");
  vi.doUnmock("./process-tree.js");
  vi.doUnmock("./windows-processes.js");
  vi.doUnmock("node:fs");
  vi.doUnmock("node:path");
  vi.resetModules();
  vi.unstubAllGlobals();
});

it("refuses to start a Linux shell without process inspection", async () => {
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "linux" } }),
  );
  const spawn = vi.fn();
  vi.doMock("@lydell/node-pty", () => ({ spawn }));
  vi.doMock("./process-tree.js", () => ({
    readProcessTable: (): Promise<never> =>
      Promise.reject(new Error("Install procps")),
  }));
  const { spawnTerminalPty } = await import("./pty.js");
  await expect(
    spawnTerminalPty(
      { file: "/bin/sh", args: [], cwd: "/tmp", env: {} },
      { cols: 80, rows: 24 },
    ),
  ).rejects.toThrow("Install procps");
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["Path", "PATH", "path"])(
  "finds Windows programs in the last %s entry without duplicating the inherited path key",
  async (pathKey) => {
    // Everything outside C:\\Missing exists, so entries tied to a current directory must be skipped.
    const path = ";bin;C:;C:\\Missing;C:\\Program Files\\PowerShell\\7";
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: "win32" } }),
    );
    vi.doMock("node:path", async () => {
      const actual =
        await vi.importActual<typeof import("node:path")>("node:path");
      return { ...actual, ...actual.win32 };
    });
    vi.doMock("node:fs", () => ({
      constants: { X_OK: 1 },
      accessSync: (file: string): void => {
        if (file.startsWith("C:\\Missing"))
          throw new Error("Executable not found");
      },
      statSync: (): { isFile(): boolean } => ({ isFile: (): boolean => true }),
    }));
    const dispose = (): void => undefined;
    const spawn = vi.fn(
      (
        _file: string,
        _args: string[],
        _options: { env: NodeJS.ProcessEnv },
      ) => ({
        pid: 123,
        onData: (): { dispose(): void } => ({ dispose }),
        onExit: (): { dispose(): void } => ({ dispose }),
      }),
    );
    vi.doMock("@lydell/node-pty", () => ({ spawn }));
    vi.doMock("./windows-processes.js", () => ({
      ensureWindowsProcessSupport: (): void => undefined,
      observeWindowsShell: (): Promise<undefined> => Promise.resolve(undefined),
    }));
    const { createTerminalPty, spawnTerminalPty } = await import("./pty.js");
    const env = { [pathKey]: path };
    const result = await createTerminalPty({
      directory: "C:\\work",
      cols: 80,
      rows: 24,
      env,
    });
    expect(result.shell).toBe("pwsh");
    expect(spawn.mock.calls[0]?.slice(0, 2)).toEqual([
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      [],
    ]);
    const options = spawn.mock.calls[0][2];
    expect(options).not.toHaveProperty("encoding");
    expect(options.env[pathKey]).toBe(path);
    expect(
      Object.keys(options.env).filter((key) => key.toUpperCase() === "PATH"),
    ).toEqual([pathKey]);
    expect(env).toEqual({ [pathKey]: path });

    const ssh = { file: "ssh.exe", args: ["host"], cwd: "C:\\work", env };
    const size = { cols: 80, rows: 24 };
    await spawnTerminalPty(ssh, size);
    expect(spawn.mock.lastCall?.slice(0, 2)).toEqual([
      "C:\\Program Files\\PowerShell\\7\\ssh.exe",
      ["host"],
    ]);
    const missing = { [pathKey]: ";bin;C:;C:\\Missing" };
    await expect(
      spawnTerminalPty({ ...ssh, env: missing }, size),
    ).rejects.toThrow("ssh.exe was not found in PATH");
    expect(spawn).toHaveBeenCalledTimes(2);
  },
);

it("loads the native dependency only on creation and retains a failed load for later requests", async () => {
  let attempts = 0;
  const failure = new Error("Native PTY binary missing");
  vi.doMock("@lydell/node-pty", () => {
    attempts += 1;
    throw failure;
  });
  const { createTerminalPty } = await import("./pty.js");
  expect(attempts).toBe(0);
  const options = { directory: "/tmp", cols: 80, rows: 24 };
  await expect(createTerminalPty(options)).rejects.toMatchObject({
    cause: failure,
  });
  await expect(createTerminalPty(options)).rejects.toMatchObject({
    cause: failure,
  });
  expect(attempts).toBe(1);
});

it("rejects a missing macOS inspection capability before allocating a shell", async () => {
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: "darwin" } }),
  );
  const spawn = vi.fn();
  vi.doMock("@lydell/node-pty", () => ({ spawn }));
  vi.doMock("./macos-session.js", () => ({
    ensureMacosSessionSupport: (): Promise<void> =>
      Promise.reject(new Error("system inspection disabled")),
  }));
  const { createTerminalPty } = await import("./pty.js");
  await expect(
    createTerminalPty({
      directory: "/tmp",
      cols: 80,
      rows: 24,
      env: { SHELL: process.execPath },
    }),
  ).rejects.toThrow("system inspection disabled");
  expect(spawn).not.toHaveBeenCalled();
});
