import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectEnvironment } from "../core/system-prompt/layers/environment.js";
import { getProjectRoot } from "../project/project-manager.js";
import {
  defaultDirectoryBoundary,
  ensureDefaultDirectory,
  isDefaultDirectory,
  resolveDefaultDirectory,
  sessionGitEnvironment,
} from "./default-directory.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ohbaby-default-workspace-"));
  vi.stubEnv("OHBABY_HOME", join(home, ".ohbaby"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("default workspace", () => {
  it("follows OHBABY_HOME", () => {
    expect(resolveDefaultDirectory()).toBe(
      join(home, ".ohbaby", "workspace", "default"),
    );
  });

  it("creates the directory once with private permissions on POSIX", async () => {
    const created = await ensureDefaultDirectory();
    expect(created).toBe(await realpath(resolveDefaultDirectory()));
    const createdStat = await stat(created);
    expect(createdStat.isDirectory()).toBe(true);
    // Windows does not expose POSIX directory permission bits.
    if (process.platform !== "win32") {
      expect(createdStat.mode & 0o777).toBe(0o700);
    }
    await expect(ensureDefaultDirectory()).resolves.toBe(created);
  });

  it("keeps existing contents and permissions", async () => {
    const directory = resolveDefaultDirectory();
    await mkdir(directory, { recursive: true, mode: 0o755 });
    const originalMode = (await stat(directory)).mode & 0o777;
    await writeFile(join(directory, "notes.md"), "keep");

    await ensureDefaultDirectory();

    expect((await stat(directory)).mode & 0o777).toBe(originalMode);
    expect(await readFile(join(directory, "notes.md"), "utf8")).toBe("keep");
  });

  it("is never absorbed by a Git repository in a parent directory", async () => {
    await mkdir(join(home, ".git"));
    const directory = await ensureDefaultDirectory();
    await mkdir(join(directory, "nested"));

    await expect(getProjectRoot(directory)).resolves.toBeNull();
    await expect(getProjectRoot(join(directory, "nested"))).resolves.toBeNull();
    await expect(detectEnvironment(directory)).resolves.toMatchObject({
      isGitRepo: false,
    });
    // An unrelated directory under the same parent still finds the repository.
    await mkdir(join(home, "project"));
    await expect(getProjectRoot(join(home, "project"))).resolves.toBe(home);
  });

  it("reports a repository created inside the default workspace", async () => {
    const directory = await ensureDefaultDirectory();
    await mkdir(join(directory, ".git"));

    await expect(getProjectRoot(directory)).resolves.toBe(directory);
    await expect(detectEnvironment(directory)).resolves.toMatchObject({
      isGitRepo: true,
    });
  });

  it("stops both Git probes at session scratch and preserves other Git ceilings", async () => {
    const scratch = join(home, ".ohbaby", "sessions", "session_1", "scratch");
    const child = join(scratch, "child");
    await mkdir(child, { recursive: true });
    await mkdir(join(home, ".git"));
    const existing = join(home, "other");
    const inherited = { GIT_CEILING_DIRECTORIES: existing };
    const ceiling = dirname(await realpath(scratch));
    for (const cwd of [scratch, child]) {
      expect(
        sessionGitEnvironment(cwd, inherited).GIT_CEILING_DIRECTORIES,
      ).toBe([ceiling, existing].join(delimiter));
      await expect(getProjectRoot(cwd)).resolves.toBeNull();
      await expect(detectEnvironment(cwd)).resolves.toMatchObject({
        isGitRepo: false,
      });
    }
    await mkdir(join(scratch, ".git"));
    for (const cwd of [scratch, child]) {
      await expect(getProjectRoot(cwd)).resolves.toBe(await realpath(scratch));
      await expect(detectEnvironment(cwd)).resolves.toMatchObject({
        isGitRepo: true,
      });
    }
    const lookalike = join(home, "sessions", "session_1", "scratch");
    await mkdir(lookalike, { recursive: true });
    expect(sessionGitEnvironment(lookalike, inherited)).toBe(inherited);
    await expect(getProjectRoot(lookalike)).resolves.toBe(home);
  });

  it("identifies the directory and its children", async () => {
    const directory = await ensureDefaultDirectory();
    expect(isDefaultDirectory(directory)).toBe(true);
    expect(isDefaultDirectory(join(directory, "child"))).toBe(false);
    expect(defaultDirectoryBoundary(join(directory, "child"))).toBe(directory);
    expect(defaultDirectoryBoundary(home)).toBeUndefined();
  });
});
