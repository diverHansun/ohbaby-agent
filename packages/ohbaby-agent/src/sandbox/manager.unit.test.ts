import { expect, it } from "vitest";
import { SandboxManager } from "./manager.js";
import { localFiles } from "../execution/local.js";
import { FileVersions } from "../tools/utils/file-versions.js";
import {
  resourcePathFor,
  acquireResources,
  leaseCoversResources,
} from "../core/tool-scheduler/resources.js";
import { createTestEnvironment } from "../execution/testing.js";
import { containsOrEqualPath } from "./boundary.js";
import { resolveToolPath } from "../utils/path-canonicalize.js";
it("B1/B2 binds versions, leases and pending locks to a filesystem across working directories", async () => {
  const env = (id: string, workdir: string) =>
    createTestEnvironment({ workdir, fs: { ...localFiles, id } });
  const a = env("A", "/repo"),
    b = env("B", "/repo"),
    sub = env("A", "/repo/sub");
  const versions = new FileVersions();
  const scope = { sessionId: "s", environment: a };
  const file = "/repo/sub/x";
  versions.remember(scope, file, ["1", "2", "3", "4", "5"]);
  expect(versions.observed({ ...scope, environment: sub }, file)).toBeDefined();
  expect(versions.observed({ ...scope, environment: b }, file)).toBeUndefined();
  const access = [
    { kind: "file", path: file, mode: "write", scope: "file" },
  ] as const;
  const lock = await acquireResources(
    [{ ...access[0], scope: "tree", path: "/repo" }],
    { resourcePath: resourcePathFor(a) },
  );
  try {
    expect(await leaseCoversResources(lock, access, resourcePathFor(sub))).toBe(
      true,
    );
    expect(await leaseCoversResources(lock, access, resourcePathFor(b))).toBe(
      false,
    );
    (
      await acquireResources(access, { resourcePath: resourcePathFor(b) })
    ).release();
  } finally {
    lock.release();
  }
});
it("B3 uses target drive, home, separator and case rules", () => {
  const rules = {
    platform: "win32",
    home: "D:\\User",
    caseSensitive: false,
  } as const;
  expect(resolveToolPath("C:\\repo", "~/file", rules)).toBe("D:\\User\\file");
  expect(containsOrEqualPath("c:/Repo", "C:\\repo\\a", rules)).toBe(true);
  expect(containsOrEqualPath("c:/Repo", "C:\\repo2", rules)).toBe(false);
  expect(containsOrEqualPath("c:/Repo", "D:\\repo", rules)).toBe(false);
});
it("B9 verifies cwd without an adapter and rejects a different filesystem", async () => {
  const manager = new SandboxManager();
  await expect(
    manager.createContext("s", { workdir: "package.json" }),
  ).rejects.toThrow("not a directory");
  await expect(
    manager.createContext("s", { workdir: "nonexistent-2b" }),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const context = await manager.createContext("s", { workdir: "." });
  expect(context.capabilities.isolation).toBe("none");
  await expect(
    manager.prepare("s", { ...localFiles, id: "other" }),
  ).rejects.toThrow("Filesystem");
  const boundary = await manager.prepare("s");
  expect(boundary.resolveCommandContext().cwd).toBe(context.workdir);
  await manager.dispose();
});

it("B3 creates the target's Windows parent and propagates a denied query", async () => {
  const { ensureWritableParent } = await import("../tools/utils/files.js");
  const dirs: string[] = [];
  const env = createTestEnvironment({
    workdir: "D:\\Repo",
    fs: {
      ...localFiles,
      id: "win",
      paths: { home: "D:\\Home", caseSensitive: false, platform: "win32" },
      targetPath: (value) => Promise.resolve(value),
      mkdir: (value) => {
        dirs.push(value);
        return Promise.resolve();
      },
    },
  });
  const signal = new AbortController().signal;
  await ensureWritableParent(env, "one/two/report", signal);
  expect(dirs).toEqual(["D:\\Repo\\one\\two"]);
  const denied = Object.assign(new Error("permission denied"), {
    code: "EACCES",
  });
  await expect(
    ensureWritableParent(
      { ...env, resolvePathForWrite: () => Promise.reject(denied) },
      "file",
      signal,
    ),
  ).rejects.toBe(denied);
  expect(dirs).toHaveLength(1);
});

it("B9 reuses a verified binding, rejects duplicates and freezes its capabilities", async () => {
  const manager = new SandboxManager();
  const context = await manager.createContext("s", { workdir: "." });
  expect(
    (await manager.ensureContext("s", { workdir: "." })).contextId,
  ).toEqual(context.contextId);
  await expect(manager.createContext("s", { workdir: "." })).rejects.toThrow(
    /already exists/u,
  );
  expect(Object.isFrozen(context.capabilities)).toBe(true);
  expect(Object.isFrozen((await manager.prepare("s")).capabilities)).toBe(true);
  await manager.dispose();
});
it("B6 scopes child bindings by session and escapes separators", async () => {
  const manager = new SandboxManager();
  const child = { sessionId: "a", contextScopeId: "b" };
  const contexts = await Promise.all(
    ["a", child, "a::b"].map((scope) =>
      manager.createContext(scope, { workdir: "." }),
    ),
  );
  expect(new Set(contexts.map((c) => c.scopeKey)).size).toBe(3);
  const sibling = await manager.prepare("a::b");
  await manager.destroySessionContexts("a");
  await expect(manager.prepare("a")).rejects.toThrow(/not found/u);
  await expect(manager.prepare(child)).rejects.toThrow(/not found/u);
  expect(sibling.assertCurrent?.bind(sibling)).not.toThrow();
  await manager.dispose();
});
it("B6 invalidates pending checks on replacement without delaying destruction", async () => {
  const manager = new SandboxManager();
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((done) => {
    resolve = done;
  });
  const pending = manager.createContext("s", {
    workdir: ".",
    files: { ...localFiles, realpath: () => promise },
  });
  await expect(manager.createContext("s", { workdir: "." })).rejects.toThrow(
    /already exists/u,
  );
  await manager.destroyContext("s");
  await manager.destroyContext("s");
  const next = await manager.createContext("s", { workdir: "." });
  resolve(next.workdir);
  await expect(pending).rejects.toThrow(/not found/u);
  expect(manager.getContext("s")?.contextId).toBe(next.contextId);
  await manager.dispose();
  await expect(
    manager.createContext("another", { workdir: "." }),
  ).rejects.toThrow(/disposed/u);
});
it.each(["replace", "dispose"] as const)(
  "B6 rejects a late storage result on %s",
  async (action) => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const manager = new SandboxManager({
      initialTrustedRoots: async () => {
        await promise;
        return [];
      },
    });
    await manager.createContext("s", { workdir: "." });
    const pending = manager.prepare("s");
    if (action === "replace") {
      await manager.destroyContext("s");
      await manager.createContext("s", { workdir: "." });
    } else await manager.dispose();
    resolve();
    await expect(pending).rejects.toThrow();
    await manager.dispose();
  },
);
it("B4 rechecks turn-specific roots while retaining active skill directories only in their scope", async () => {
  let turn = 0;
  const manager = new SandboxManager({
    initialTrustedRoots: () =>
      Promise.resolve([
        { kind: "session-scratch", path: "scratch-" + String(++turn) },
      ]),
  });
  const scope = { sessionId: "a", contextScopeId: "child" };
  await manager.createContext(scope, { workdir: "." });
  const first = await manager.prepare(scope);
  await first.trustPath({ kind: "active-skill", path: "skills" });
  const next = await manager.prepare(scope);
  expect(
    first.trustedRoots().find((root) => root.kind === "session-scratch")?.path,
  ).toMatch(/scratch-1$/u);
  expect(
    next.trustedRoots().find((root) => root.kind === "session-scratch")?.path,
  ).toMatch(/scratch-2$/u);
  expect(next.trustedRoots().some((root) => root.kind === "active-skill")).toBe(
    true,
  );
  await manager.destroyContext(scope);
  expect(first.assertCurrent?.bind(first)).toThrow();
  await manager.dispose();
});
