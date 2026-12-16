import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostLocalEnvironment,
  createHostLocalSandboxManager,
} from "./host-local-environment.js";

const cleanupDirectories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of cleanupDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
});

function normalizeForBoundary(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

describe("createHostLocalEnvironment", () => {
  it("expands home paths and preserves literal tilde directories", async () => {
    const home = await realpath(
      await mkdtemp(path.join(tmpdir(), "ohbaby-home-")),
    );
    cleanupDirectories.push(home);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const environment = createHostLocalEnvironment(home);
    for (const value of [
      "~",
      "~/",
      ...(process.platform === "win32" ? ["~\\"] : []),
    ]) {
      expect(environment.resolvePath(value)).toBe(environment.workdir);
    }
    expect(environment.resolvePath("./~")).toBe(
      path.join(environment.workdir, "~"),
    );
    expect(environment.resolvePath("~user")).toBe(
      path.join(environment.workdir, "~user"),
    );
  });

  it("resolves home and a literal tilde through a sandbox lease", async () => {
    const home = await realpath(
      await mkdtemp(path.join(tmpdir(), "ohbaby-home-")),
    );
    cleanupDirectories.push(home);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    await mkdir(path.join(home, "~"));
    await writeFile(path.join(home, "~", "note.txt"), "literal");
    const manager = createHostLocalSandboxManager(home);
    const lease = await manager.acquire("tilde");
    try {
      expect(lease.resolvePath("~")).toBe(home);
      expect(await lease.resolvePathForExisting("./~/note.txt")).toBe(
        path.join(home, "~", "note.txt"),
      );
    } finally {
      await manager.release(lease);
      await manager.dispose();
    }
  });

  it("allows relative writes inside a canonicalized temporary workspace", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    cleanupDirectories.push(workdir);
    const environment = createHostLocalEnvironment(workdir);

    const resolved = await environment.resolvePathForWrite("inside.txt");
    const canonicalWorkdir = await realpath(workdir);

    expect(path.basename(resolved)).toBe("inside.txt");
    expect(
      path.relative(
        normalizeForBoundary(canonicalWorkdir),
        normalizeForBoundary(resolved),
      ),
    ).toBe("inside.txt");
  });

  it("does not require the workspace directory to exist at environment creation time", () => {
    const workdir = path.join(tmpdir(), "ohbaby-host-local-missing-workspace");

    expect(() => createHostLocalEnvironment(workdir)).not.toThrow();
  });

  it("allows explicit absolute paths inside the workspace", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    cleanupDirectories.push(workdir);
    const environment = createHostLocalEnvironment(workdir);
    const insideFile = path.join(environment.workdir, "note.txt");
    await writeFile(insideFile, "internal\n", "utf8");

    expect(environment.resolvePath(insideFile)).toBe(path.resolve(insideFile));
    await expect(environment.resolvePathForExisting(insideFile)).resolves.toBe(
      await realpath(insideFile),
    );
    await expect(
      environment.resolvePathForWrite(path.join(workdir, "new.txt")),
    ).resolves.toBe(path.join(await realpath(workdir), "new.txt"));
  });

  it("allows dot-dot-prefixed directories inside the workspace", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    cleanupDirectories.push(workdir);
    const environment = createHostLocalEnvironment(workdir);
    const directory = path.join(environment.workdir, "..cache");
    const file = path.join(directory, "note.txt");
    await mkdir(directory);
    await writeFile(file, "internal\n", "utf8");

    expect(environment.resolvePath(path.join("..cache", "note.txt"))).toBe(
      path.resolve(environment.workdir, "..cache", "note.txt"),
    );
    await expect(
      environment.resolvePathForExisting(path.join("..cache", "note.txt")),
    ).resolves.toBe(await realpath(file));
    await expect(
      environment.resolvePathForWrite(path.join("..cache", "new.txt")),
    ).resolves.toBe(path.join(await realpath(directory), "new.txt"));
  });

  it("rejects explicit absolute paths outside the workspace", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    const outside = await mkdtemp(path.join(tmpdir(), "ohbaby-host-outside-"));
    cleanupDirectories.push(workdir, outside);
    const outsideFile = path.join(outside, "note.txt");
    await writeFile(outsideFile, "external\n", "utf8");
    const environment = createHostLocalEnvironment(workdir);

    expect(() => environment.resolvePath(outsideFile)).toThrow(
      /Path escapes workspace/u,
    );
    await expect(
      environment.resolvePathForExisting(outsideFile),
    ).rejects.toThrow(/Path escapes workspace/u);
    await mkdir(path.join(outside, "new-parent"));
    await expect(
      environment.resolvePathForWrite(
        path.join(outside, "new-parent", "new.txt"),
      ),
    ).rejects.toThrow(/Path escapes workspace/u);
  });
});

describe("createHostLocalSandboxManager", () => {
  it("acquires rich host-local leases for configured session workdirs", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    cleanupDirectories.push(workdir);
    const manager = createHostLocalSandboxManager(process.cwd());

    await manager.setSessionWorkdir("session_1", workdir);
    const lease = await manager.acquire("session_1");

    expect(lease).toMatchObject({
      fsId: "local",
      sessionId: "session_1",
      workdir: await realpath(workdir),
    });
    expect(lease.leaseId).toEqual(expect.any(String));
    await expect(lease.preflight("pwd", "bash")).resolves.toMatchObject({
      shellKind: "bash",
    });

    await manager.release(lease);
    await manager.destroyContext("session_1");
  });

  it("uses the fallback workdir when no session workdir is configured", async () => {
    const workdir = await mkdtemp(path.join(tmpdir(), "ohbaby-host-local-"));
    cleanupDirectories.push(workdir);
    const manager = createHostLocalSandboxManager(workdir);

    const lease = await manager.acquire("session_fallback");

    expect(lease.workdir).toBe(await realpath(workdir));
    await manager.release(lease);
    await manager.destroyContext("session_fallback");
  });

  it("keeps scoped child-session workdirs independent", async () => {
    const firstWorkdir = await mkdtemp(
      path.join(tmpdir(), "ohbaby-host-local-a-"),
    );
    const secondWorkdir = await mkdtemp(
      path.join(tmpdir(), "ohbaby-host-local-b-"),
    );
    cleanupDirectories.push(firstWorkdir, secondWorkdir);
    const manager = createHostLocalSandboxManager(process.cwd());

    const first = await manager.acquire({
      contextScopeId: "subagent_a",
      sessionId: "child_1",
      workdir: firstWorkdir,
    });
    const second = await manager.acquire({
      contextScopeId: "subagent_b",
      sessionId: "child_1",
      workdir: secondWorkdir,
    });

    expect(first).toMatchObject({
      contextScopeId: "subagent_a",
      scopeKey: "child_1::subagent_a",
      sessionId: "child_1",
      workdir: await realpath(firstWorkdir),
    });
    expect(second).toMatchObject({
      contextScopeId: "subagent_b",
      scopeKey: "child_1::subagent_b",
      sessionId: "child_1",
      workdir: await realpath(secondWorkdir),
    });

    await first.release();
    await manager.destroyContext({
      contextScopeId: "subagent_a",
      sessionId: "child_1",
    });

    expect(second.resolvePath("still-here.txt")).toBe(
      path.join(await realpath(secondWorkdir), "still-here.txt"),
    );
    await second.release();
  });
});
