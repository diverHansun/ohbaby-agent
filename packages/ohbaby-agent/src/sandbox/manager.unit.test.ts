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
    manager.acquire("s", { ...localFiles, id: "other" }),
  ).rejects.toThrow("Filesystem");
  const lease = await manager.acquire("s");
  expect(lease.resolveCommandContext().cwd).toBe(context.workdir);
  await lease.release();
  await manager.dispose();
});
