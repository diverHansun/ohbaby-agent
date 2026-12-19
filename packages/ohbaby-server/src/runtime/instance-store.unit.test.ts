import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstanceStore } from "./instance-store.js";
import {
  resolveWorkspaceScope,
  WorkspaceScopeError,
} from "./workspace-scope.js";

describe("InstanceStore", () => {
  it("deduplicates concurrent loads for the same canonical scope", async () => {
    let releaseCreate: (() => void) | undefined;
    const create = vi.fn(
      () =>
        new Promise<{ dispose(): void }>((resolve) => {
          releaseCreate = (): void => {
            resolve({ dispose: vi.fn() });
          };
        }),
    );
    const store = new InstanceStore({
      create,
      resolveScope: (): Promise<string> => Promise.resolve("/repo"),
    });

    const first = store.load("/repo/a");
    const second = store.load("/repo/b");
    await vi.waitFor((): void => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    releaseCreate?.();

    await expect(first).resolves.toBe(await second);
    expect(store.loadedScopeKeys()).toEqual(["/repo"]);
  });

  it("evicts a failed creation so a later load can retry", async () => {
    const instance = { dispose: vi.fn() };
    const create = vi
      .fn<() => Promise<typeof instance>>()
      .mockRejectedValueOnce(new Error("load failed"))
      .mockResolvedValueOnce(instance);
    const store = new InstanceStore({
      create,
      resolveScope: (): Promise<string> => Promise.resolve("/repo"),
    });

    await expect(store.load("/repo")).rejects.toThrow("load failed");
    await expect(store.load("/repo")).resolves.toBe(instance);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("disposes every successfully loaded instance", async () => {
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    const store = new InstanceStore({
      create: (scopeKey: string): Promise<{ dispose(): void }> =>
        Promise.resolve({ dispose: scopeKey === "/a" ? disposeA : disposeB }),
      resolveScope: (directory: string): Promise<string> =>
        Promise.resolve(directory),
    });
    await Promise.all([store.load("/a"), store.load("/b")]);

    await store.disposeAll();

    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).toHaveBeenCalledTimes(1);
    expect(store.loadedScopeKeys()).toEqual([]);
  });
});

describe("resolveWorkspaceScope", () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanupDirs
        .splice(0)
        .map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  it.skipIf(process.platform === "win32")(
    "keeps a trailing space in the selected directory name",
    async () => {
      const base = await mkdtemp(join(tmpdir(), "ohbaby-spaces-"));
      cleanupDirs.push(base);
      const name = join(base, "pkg");
      await mkdir(name);
      await expect(resolveWorkspaceScope(name + " ")).rejects.toMatchObject({
        code: "directory-unavailable",
      });
      await mkdir(name + " ");
      expect(await resolveWorkspaceScope(name + " ")).toBe(
        (await realpath(name)) + " ",
      );
    },
  );
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "rejects a readable directory without search permission",
    async () => {
      const root = await mkdtemp(
        join(tmpdir(), "ohbaby-workspace-permission-"),
      );
      cleanupDirs.push(root);
      await chmod(root, 0o400);
      try {
        await expect(resolveWorkspaceScope(root)).rejects.toMatchObject({
          code: "directory-unavailable",
        });
      } finally {
        await chmod(root, 0o700);
      }
    },
  );

  it("isolates sibling workspaces in one Git repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-workspace-"));
    cleanupDirs.push(root);
    const nested = join(root, "packages", "app");
    await mkdir(join(root, ".git"));
    await mkdir(nested, { recursive: true });

    const sibling = join(root, "packages", "sdk");
    await mkdir(sibling);
    const create = vi.fn((directory: string) =>
      Promise.resolve({
        directory,
        dispose: vi.fn(),
      }),
    );
    const store = new InstanceStore({
      resolveScope: resolveWorkspaceScope,
      create,
    });
    const [app, sdk, sameApp] = await Promise.all([
      store.load(nested),
      store.load(sibling),
      store.load(nested),
    ]);
    expect(app).toBe(sameApp);
    expect(app.directory).toBe(await realpath(nested));
    expect(sdk.directory).toBe(await realpath(sibling));
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("keeps symlink and real workspace requests on the same backend", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-workspace-symlink-"));
    cleanupDirs.push(root);
    const workspace = join(root, "workspace");
    const alias = join(root, "alias");
    await mkdir(workspace);
    await symlink(workspace, alias, "dir");
    const canonical = await realpath(workspace);
    const store = new InstanceStore({
      resolveScope: resolveWorkspaceScope,
      create: (
        scopeKey: string,
      ): Promise<{ readonly scopeKey: string; dispose(): void }> =>
        Promise.resolve({ scopeKey, dispose: () => undefined }),
    });
    try {
      const [direct, linked] = await Promise.all([
        store.load(workspace),
        store.load(alias),
      ]);
      expect(linked).toBe(direct);
      expect(linked.scopeKey).toBe(canonical);
      expect(store.loadedScopeKeys()).toEqual([canonical]);
    } finally {
      await store.disposeAll();
    }
  });

  it("rejects missing, relative, unavailable, and non-directory inputs", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-workspace-"));
    cleanupDirs.push(root);
    const file = join(root, "file.txt");
    await writeFile(file, "not a directory", "utf8");

    await expect(resolveWorkspaceScope(" ")).rejects.toMatchObject({
      code: "directory-required",
    } satisfies Partial<WorkspaceScopeError>);
    await expect(resolveWorkspaceScope("relative/path")).rejects.toMatchObject({
      code: "directory-must-be-absolute",
    } satisfies Partial<WorkspaceScopeError>);
    await expect(
      resolveWorkspaceScope(join(root, "missing")),
    ).rejects.toMatchObject({ code: "directory-unavailable" });
    await expect(resolveWorkspaceScope(file)).rejects.toMatchObject({
      code: "directory-not-directory",
    });
  });
});

it("closes admission before waiting for a workspace creation already in flight", async () => {
  let finish!: (value: { closeAdmission(): void; dispose(): void }) => void;
  const disposed: string[] = [];
  const store = new InstanceStore({
    create: (): Promise<{ closeAdmission(): void; dispose(): void }> =>
      new Promise<{ closeAdmission(): void; dispose(): void }>((resolve) => {
        finish = resolve;
      }),
  });
  const loading = store.loadScope("/pending");
  await Promise.resolve();
  const closing = store.disposeAll();
  await expect(store.loadScope("/late")).rejects.toThrow(/closing/i);
  finish({
    closeAdmission: () => {
      disposed.push("closed");
    },
    dispose: () => {
      disposed.push("disposed");
    },
  });
  await loading;
  await closing;
  expect(disposed).toEqual(["closed", "disposed"]);
});
