import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseAbsolutePath,
  resolveHostFile,
  resolveScratchRoot,
  scratchDisplayPath,
} from "./path-guard.js";

describe("parseAbsolutePath", () => {
  it.each([
    null,
    "",
    "notes.txt",
    "/notes\0.txt",
    "/./notes.txt",
    "/a/../notes.txt",
  ])("rejects an invalid absolute path: %j", async (file) => {
    await expect(
      Promise.resolve().then(() => parseAbsolutePath(file, "linux")),
    ).rejects.toMatchObject({ code: "INVALID_FILE_PATH" });
  });

  it.each([
    "\\\\server\\share\\note.txt",
    "//server/share/note.txt",
    "\\\\?\\C:\\note.txt",
    "\\\\.\\pipe\\note.txt",
    "\\note.txt",
    "/note.txt",
    "C:note.txt",
  ])("rejects non-drive paths on Windows: %s", async (file) => {
    await expect(
      Promise.resolve().then(() => parseAbsolutePath(file, "win32")),
    ).rejects.toMatchObject({ code: "INVALID_FILE_PATH" });
  });

  it.each(["C:/x/y.txt", "C:\\x\\y.txt"])(
    "accepts an absolute drive path on Windows: %s",
    (file) => {
      expect(parseAbsolutePath(file, "win32")).toBe(file);
    },
  );
});

describe("resolveHostFile", () => {
  let dir: string;

  beforeEach(async () => {
    const temp = process.platform === "darwin" ? "/tmp" : os.tmpdir();
    dir = await fs.mkdtemp(path.join(temp, "host-file-guard-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("uses the file's canonical parent even when the temp directory is aliased", async () => {
    const file = path.join(dir, "note.txt");
    await fs.writeFile(file, "note");
    await expect(resolveHostFile(file)).resolves.toEqual({
      root: { kind: "host", path: await fs.realpath(dir), followLinks: false },
      relative: "note.txt",
    });
  });

  it("follows an alias to the intended file and uses its real name", async (context) => {
    const file = path.join(dir, "real.txt");
    const link = path.join(dir, "link.txt");
    await fs.writeFile(file, "note");
    try {
      await fs.symlink(file, link, "file");
    } catch (error) {
      if (
        process.platform === "win32" &&
        (error as NodeJS.ErrnoException).code === "EPERM"
      ) {
        context.skip();
        return;
      }
      throw error;
    }
    await expect(resolveHostFile(link)).resolves.toEqual({
      root: { kind: "host", path: await fs.realpath(dir), followLinks: false },
      relative: "real.txt",
    });
  });

  it("maps a missing path to FILE_NOT_FOUND", async () => {
    await expect(
      resolveHostFile(path.join(dir, "missing.txt")),
    ).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
    });
  });

  it("maps inaccessible parent directories to FILE_ACCESS_DENIED", async () => {
    vi.spyOn(fs, "realpath").mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    await expect(
      resolveHostFile(path.join(dir, "note.txt")),
    ).rejects.toMatchObject({
      code: "FILE_ACCESS_DENIED",
    });
  });
});

it("reports the same session root before and after the first write through a home alias", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scratch-alias-"));
  const home = path.join(dir, "home");
  const alias = path.join(dir, "alias");
  try {
    await fs.mkdir(home);
    await fs.symlink(
      home,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    vi.stubEnv("OHBABY_HOME", alias);
    expect(await resolveScratchRoot("chat")).toBeUndefined();
    const before = await scratchDisplayPath("chat");
    await fs.mkdir(path.join(home, "sessions", "chat", "scratch"), {
      recursive: true,
    });
    expect((await resolveScratchRoot("chat"))?.path).toBe(before);
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
