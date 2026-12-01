import { ChildProcess, type SpawnOptions } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalOpenAppId } from "ohbaby-sdk";
import { describe, expect, it, vi, type Mock } from "vitest";
import { ExternalOpenService } from "./external-open.js";
import { scopeChanged } from "./errors.js";

function fixture(
  platform: "darwin" | "win32" | "linux",
  environment: NodeJS.ProcessEnv,
  available: string[],
): {
  service: ExternalOpenService;
  files: Set<string>;
  clock: { now: number };
  executable: Mock<(name: string) => Promise<boolean>>;
  spawn: Mock<
    (
      file: string,
      args: readonly string[],
      options: SpawnOptions,
    ) => ChildProcess
  >;
} {
  const files = new Set(available);
  const executable = vi.fn(
    (name: string): Promise<boolean> => Promise.resolve(files.has(name)),
  );
  const spawn = vi.fn(
    (
      _file: string,
      _args: readonly string[],
      _options: SpawnOptions,
    ): ChildProcess => {
      const child = new ChildProcess();
      queueMicrotask(() => {
        child.emit("spawn");
        child.emit("close", 0, null);
      });
      return child;
    },
  );
  const clock = { now: 0 };
  const service = new ExternalOpenService({
    platform,
    env: environment,
    homeDirectory: "/home/user",
    isExecutable: executable,
    exists: (name, kind): Promise<boolean> =>
      Promise.resolve(
        files.has(name) && (kind === "directory") === name.endsWith(".app"),
      ),
    spawn,
    now: (): number => clock.now,
  });
  return { service, executable, files, spawn, clock };
}

function open(
  service: ExternalOpenService,
  physicalPath: string,
  target: ExternalOpenAppId,
  isDirectory = false,
): Promise<void> {
  return service.open({
    physicalPath,
    target,
    isDirectory,
    beforeSpawn: () => Promise.resolve(),
  });
}

describe("external editor and file manager handoff", () => {
  it("verifies macOS bundles before offering them, and passes a single literal file argument to open", async () => {
    const bundle = "/home/user/Applications/Visual Studio Code.app";
    const { service, spawn } = fixture("darwin", { PATH: "/bin" }, [
      "/usr/bin/open",
      bundle,
      bundle + "/Contents/MacOS/Code",
      "/Applications/Cursor.app",
    ]);
    expect(await service.capabilities()).toEqual({
      platform: "darwin",
      editors: [{ id: "vscode", label: "VS Code" }],
      revealLabel: "Show in Finder",
    });
    const file = "/work/-day 1, 图 & '$var'.md";
    await open(service, file, "vscode");
    await open(service, file, "reveal");
    await open(service, "/work", "reveal", true);
    expect(spawn.mock.calls.map(([exe, args]) => [exe, args])).toEqual([
      ["/usr/bin/open", ["-a", bundle, file]],
      ["/usr/bin/open", ["-R", file]],
      ["/usr/bin/open", ["/work"]],
    ]);
    expect(spawn.mock.calls.every(([, , opts]) => opts.shell === false)).toBe(
      true,
    );
  });

  it("offers Grok Build under its new bundle name before the legacy Cursor.app", async () => {
    const renamed = "/Applications/Grok Build.app";
    const { service, spawn } = fixture("darwin", {}, [
      "/usr/bin/open",
      renamed + "/Contents/MacOS/Grok Build",
      "/Applications/Cursor.app/Contents/MacOS/Cursor",
    ]);
    expect((await service.capabilities()).editors).toEqual([
      { id: "grok-build", label: "Grok Build" },
    ]);
    await open(service, "/work/a.md", "grok-build");
    expect(spawn.mock.calls[0]?.[1]).toEqual(["-a", renamed, "/work/a.md"]);
  });

  it("reports when macOS open starts but cannot hand the file to the cached editor", async () => {
    const editor = "/Applications/Cursor.app/Contents/MacOS/Cursor";
    const { service, files, spawn } = fixture("darwin", {}, [
      "/usr/bin/open",
      editor,
    ]);
    expect((await service.capabilities()).editors).toHaveLength(1);
    files.delete(editor);
    spawn.mockImplementationOnce(() => {
      const child = new ChildProcess();
      queueMicrotask(() => {
        child.emit("spawn");
        child.emit("close", 1, null);
      });
      return child;
    });
    await expect(
      open(service, "/work/note.md", "grok-build"),
    ).rejects.toMatchObject({
      code: "OPEN_TARGET_UNAVAILABLE",
      status: 400,
    });
    expect((await service.capabilities()).editors).toEqual([]);
  });

  it("resolves a Windows CLI shim to the installed exe and hides orphan batch files", async () => {
    const win = String.raw;
    const root = win`C:\Program Files\custom`;
    const dir = win`C:\Program Files\custom\bin`;
    const explorer = win`C:\Windows\explorer.exe`;
    const { service, spawn } = fixture(
      "win32",
      { Path: dir, SystemRoot: win`C:\Windows` },
      [explorer, root + "\\Code.exe", dir + "\\code.cmd", dir + "\\cursor.cmd"],
    );
    expect(await service.capabilities()).toEqual({
      platform: "win32",
      editors: [{ id: "vscode", label: "VS Code" }],
      revealLabel: "Show in Explorer",
    });
    const file = win`D:\工作 空间\2027,计划.txt`;
    await open(service, file, "vscode");
    await open(service, file, "reveal");
    await open(service, win`D:\工作 空间`, "reveal", true);
    expect(spawn.mock.calls[0]).toEqual([
      root + "\\Code.exe",
      ["--", file],
      expect.objectContaining({ shell: false }),
    ]);
    expect(spawn.mock.calls[1]).toEqual([
      explorer,
      [`/select,"${file}"`],
      expect.objectContaining({ windowsVerbatimArguments: true, shell: false }),
    ]);
    expect(spawn.mock.calls[2]).toEqual([
      explorer,
      ['"' + win`D:\工作 空间` + '"'],
      expect.objectContaining({ windowsVerbatimArguments: true }),
    ]);
    for (const bad of [
      file + '"',
      file + "\r",
      "relative",
      String.raw`\work\report.txt`,
      "D:report.txt",
    ]) {
      await expect(open(service, bad, "reveal")).rejects.toMatchObject({
        code: "INVALID_FILE_PATH",
      });
    }
    await expect(open(service, file, "grok-build")).rejects.toMatchObject({
      code: "OPEN_TARGET_UNAVAILABLE",
      status: 400,
    });
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("offers an editor found directly on the Windows PATH without a batch wrapper", async () => {
    const dir = String.raw`D:\editors`;
    const { service } = fixture("win32", { Path: dir }, [dir + "\\Cursor.exe"]);
    expect((await service.capabilities()).editors).toEqual([
      { id: "grok-build", label: "Grok Build" },
    ]);
  });

  it("normalizes synchronous OS launch failures as well as error events", async () => {
    const { service, spawn } = fixture("linux", { PATH: "/bin" }, [
      "/bin/code",
    ]);
    spawn.mockImplementationOnce(() => {
      throw new Error("spawn failed");
    });
    await expect(open(service, "/work/a", "vscode")).rejects.toMatchObject({
      code: "OPEN_TARGET_UNAVAILABLE",
      status: 400,
    });
  });

  it("opens the containing directory on Linux only when a desktop is available", async () => {
    const files = ["/bin/cursor", "/bin/xdg-open"];
    const headless = fixture("linux", { PATH: "/bin" }, files);
    expect((await headless.service.capabilities()).revealLabel).toBeNull();
    const { service, spawn } = fixture(
      "linux",
      { WAYLAND_DISPLAY: "wayland-1", PATH: ".:/bin" },
      files,
    );
    expect((await service.capabilities()).revealLabel).toBe(
      "Open Containing Folder",
    );
    await open(service, "/work/目录/a.md", "reveal");
    await open(service, "/work/目录", "reveal", true);
    expect(spawn.mock.calls.map(([exe, args]) => [exe, args])).toEqual([
      ["/bin/xdg-open", ["/work/目录"]],
      ["/bin/xdg-open", ["/work/目录"]],
    ]);
  });

  it("shares discovery for 60 seconds and leaves no async probe between final validation and spawn", async () => {
    const { service, files, spawn, clock, executable } = fixture(
      "linux",
      { PATH: "/bin" },
      [],
    );
    const first = await Promise.all([
      service.capabilities(),
      service.capabilities(),
    ]);
    expect(first[0].editors).toEqual([]);
    const probes = executable.mock.calls.length;
    files.add("/bin/code");
    clock.now = 59_999;
    expect((await service.capabilities()).editors).toEqual([]);
    expect(executable).toHaveBeenCalledTimes(probes);
    clock.now = 60_000;
    const validate = vi.fn((): never => {
      throw scopeChanged();
    });
    await expect(
      service.open({
        physicalPath: "/work/a",
        target: "vscode",
        isDirectory: false,
        beforeSpawn: validate,
      }),
    ).rejects.toMatchObject({ code: "FILE_SCOPE_CHANGED" });
    expect(validate).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
    expect(validate.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...executable.mock.invocationCallOrder),
    );
  });

  it("waits for the OS spawn event, maps launch errors and invalidates stale capabilities", async () => {
    const { service, files, spawn } = fixture("linux", { PATH: "/bin" }, [
      "/bin/code",
    ]);
    const child = new ChildProcess();
    spawn.mockReturnValueOnce(child);
    const pending = open(service, "/work/a", "vscode");
    await vi.waitFor(() => {
      expect(child.listenerCount("error")).toBe(1);
    });
    files.clear();
    child.emit("error", new Error("program removed"));
    await expect(pending).rejects.toMatchObject({
      code: "OPEN_TARGET_UNAVAILABLE",
      status: 400,
    });
    expect((await service.capabilities()).editors).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "starts a real executable and preserves literal arguments",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "ohbaby-editor-"));
      try {
        const command = join(dir, "code");
        const dispatcher = join(dir, "dispatcher");
        await symlink(dispatcher, command);
        await writeFile(
          dispatcher,
          '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\n',
          { mode: 0o700 },
        );
        await mkdir(join(dir, "cursor"));
        const service = new ExternalOpenService({
          platform: "linux",
          env: { PATH: dir },
        });
        expect((await service.capabilities()).editors).toEqual([
          { id: "vscode", label: "VS Code" },
        ]);
        const file = join(dir, 'Hello, 图 &$15; "day".md');
        await open(service, file, "vscode");
        await vi.waitFor(async () => {
          expect(await readFile(command + ".args", "utf8")).toBe(
            "--\n" + file + "\n",
          );
        });
        await chmod(command, 0o600);
        await expect(open(service, file, "vscode")).rejects.toMatchObject({
          code: "OPEN_TARGET_UNAVAILABLE",
        });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
