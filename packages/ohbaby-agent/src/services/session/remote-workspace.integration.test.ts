import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import { ensureDefaultDirectory } from "../../paths/index.js";
import {
  DatabasePromptSubmissionStore,
  InMemoryPromptSubmissionStore,
  PromptIdempotencyConflictError,
  WorkspacePromptScheduler,
} from "../../runtime/prompt-scheduler/index.js";
import { closeDatabase, getDatabase, initDatabase } from "../database/index.js";
import { restoreArchivedSession } from "./archive.js";
import { copySessionHistory } from "./copy-history.js";
import {
  createDatabaseSessionStore,
  writeSessionWorkspaceBinding,
} from "./database-store.js";
import { listGlobalSessions, searchGlobalSessions } from "./global-query.js";
import { createSessionManager } from "./manager.js";
import {
  commitRemoteWorkspace,
  createRemoteWorkspace,
  listRemoteGroups,
  readRemoteWorkspace,
  remoteWorkspaceSummary,
} from "./remote-workspace.js";
import type { SessionManager } from "./types.js";
import { planSessionWorkspaceMove } from "./workspace-move.js";

let root: string;
let host: string;
let manager: SessionManager;
const target = {
  host: "lab",
  expectedIdentity: { account: "pi", fingerprint: "SHA256:lab" },
};
const web = { path: "/srv/web", key: "/srv/web" };
const api = { path: "/srv/api", key: "/srv/api" };
const initial = createRemoteWorkspace(target, [web, api]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ohbaby-ssh-binding-"));
  vi.stubEnv("OHBABY_HOME", join(root, "home"));
  host = await ensureDefaultDirectory();
  initDatabase({ dbPath: join(root, "session.db") });
  manager = createSessionManager({
    bus: createBus(),
    store: createDatabaseSessionStore(),
    messageCleaner: { removeMessages: () => Promise.resolve() },
    projectResolver: {
      fromDirectory: (directory) => ({ id: "global", rootPath: directory }),
    },
  });
});

afterEach(async () => {
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("atomically binds a verified root to its first accepted prompt and compares the original selection on retry", async () => {
  const { id: sessionId } = await manager.create(host);
  const store = new DatabasePromptSubmissionStore();
  const input = {
    sessionId,
    scopeKey: host,
    text: "first",
    promptId: "p",
    clientRequestId: "r",
    userMessageId: "m",
    maxQueuedPrompts: 1,
    initialRemoteWorkspace: initial,
    commitInitialWorkspace: vi.fn(),
  };
  await expect(
    store.accept({ ...input, maxQueuedPrompts: 0 }),
  ).rejects.toMatchObject({ code: "QUEUE_FULL" });
  await expect(
    store.accept({
      ...input,
      checkInitialWorkspace: () => {
        throw new Error("cancelled");
      },
    }),
  ).rejects.toThrow("cancelled");
  expect(readRemoteWorkspace(sessionId)).toBeUndefined();
  expect(await store.get("p")).toBeUndefined();
  expect(input.commitInitialWorkspace).not.toHaveBeenCalled();
  expect((await store.accept(input)).inserted).toBe(true);
  expect(readRemoteWorkspace(sessionId)).toEqual(initial);
  const moved = await commitRemoteWorkspace(sessionId, initial, {
    directories: ["w2", "w1"],
  });
  expect(moved.workingDirectory).toBe(host);
  expect(moved.pendingWorkingDirectory).toBeUndefined();
  expect((await store.accept(input)).inserted).toBe(false);
  expect(input.commitInitialWorkspace).toHaveBeenCalledOnce();
  for (const next of [
    undefined,
    createRemoteWorkspace(target, [api, web]),
    createRemoteWorkspace({ ...target, port: 22 }, [web, api]),
  ])
    await expect(
      store.accept({ ...input, initialRemoteWorkspace: next }),
    ).rejects.toBeInstanceOf(PromptIdempotencyConflictError);
  expect((await store.get("p"))?.scopeKey).toBe(host);
  await expect(
    store.accept({ ...input, promptId: "second", clientRequestId: "r2" }),
  ).rejects.toThrow("stale");
  await expect(
    new InMemoryPromptSubmissionStore().accept(input),
  ).rejects.toThrow("persistent");
});

it("checks the binding on a scheduler receipt before resolving another session", async () => {
  const { id: sessionId } = await manager.create(host);
  const scheduler = new WorkspacePromptScheduler({
    scopeKey: host,
    store: new DatabasePromptSubmissionStore(),
    execute: (): Promise<{ status: "succeeded" }> =>
      Promise.resolve({ status: "succeeded" }),
  });
  const input = {
    sessionId,
    clientRequestId: "r",
    text: "start",
    initialRemoteWorkspace: initial,
  };
  try {
    const first = await scheduler.accept(input);
    await scheduler.waitForCompletion(first.record.promptId);
    const resolve = vi.fn(() => Promise.resolve(sessionId));
    const retry = await scheduler.accept({ ...input, sessionId: resolve });
    expect(retry.record.promptId).toBe(first.record.promptId);
    expect(resolve).not.toHaveBeenCalled();
    await expect(
      scheduler.accept({ ...input, initialRemoteWorkspace: undefined }),
    ).rejects.toBeInstanceOf(PromptIdempotencyConflictError);
  } finally {
    scheduler.close();
  }
});

it("rejects stale edits, legacy moves and local reuse without recycling revoked IDs", async () => {
  const { id } = await manager.create(host, { remoteWorkspace: initial });
  const db = getDatabase();
  expect(await manager.findReusableEmptyPrimary(host)).toBeNull();
  for (const move of [
    "/srv/web",
    null,
    { workspaceDirectory: null, additionalWorkspaceDirectories: [] },
  ]) {
    expect(() => planSessionWorkspaceMove(id, move)).toThrow("SSH");
  }
  expect(() => writeSessionWorkspaceBinding(db, id, {}, 3)).toThrow("stale");
  await expect(
    createDatabaseSessionStore().update(id, { remoteWorkspace: undefined }),
  ).rejects.toThrow("stale");
  await expect(
    manager.recordWorkingDirectory(id, "/srv/web"),
  ).rejects.toThrow();
  await expect(
    commitRemoteWorkspace(id, initial, { directories: ["w1"] }, () => {
      throw new Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  const removed = await commitRemoteWorkspace(id, initial, { directories: [] });
  expect(removed.remoteWorkspace).toEqual({ ...initial, directories: [] });
  if (!removed.remoteWorkspace) throw new Error("Missing SSH binding");
  await expect(
    commitRemoteWorkspace(id, initial, { directories: ["w1"] }),
  ).rejects.toThrow("stale");
  await expect(
    commitRemoteWorkspace(id, removed.remoteWorkspace, {
      directories: ["w1"],
    }),
  ).rejects.toThrow("stale");
  await commitRemoteWorkspace(id, removed.remoteWorkspace, {
    directories: [web, web],
  });
  expect(readRemoteWorkspace(id)?.directories).toEqual([{ ...web, id: "w3" }]);
});

it("switches authorized directories while disconnected and rejects a new one", async () => {
  const { id } = await manager.create(host, { remoteWorkspace: initial });
  const off = (await commitRemoteWorkspace(id, initial, { disconnected: true }))
    .remoteWorkspace;
  if (!off) throw new Error("Missing binding");
  const moved = (
    await commitRemoteWorkspace(id, off, { directories: ["w2", "w1"] })
  ).remoteWorkspace;
  expect(moved).toEqual({
    ...off,
    directories: [...off.directories].reverse(),
  });
  if (!moved) throw new Error("Missing moved binding");
  await expect(
    commitRemoteWorkspace(id, moved, {
      directories: ["w1", { path: "/new", key: "/new" }],
    }),
  ).rejects.toThrow("stale");
  expect(readRemoteWorkspace(id)).toEqual(moved);
});

it("keeps disconnect version, device and numbering through restart, fork and archive", async () => {
  const { id } = await manager.create(host, { remoteWorkspace: initial });
  const off = (await commitRemoteWorkspace(id, initial, { disconnected: true }))
    .remoteWorkspace;
  if (!off) throw new Error("Missing SSH binding");
  expect(off).toEqual({ ...initial, accessVersion: 1, disconnected: true });
  await expect(
    commitRemoteWorkspace(id, off, { directories: [api] }),
  ).rejects.toThrow("stale");
  const { sessionId: fork } = copySessionHistory(getDatabase(), {
    sourceSessionId: id,
    cutRunId: null,
    promptScopeKey: host,
    title: "fork",
  });
  const { sessionId: side } = copySessionHistory(getDatabase(), {
    sourceSessionId: id,
    cutRunId: null,
    promptScopeKey: host,
    title: "side",
    data: {
      sideChat: {
        mainSessionId: id,
        ownerPid: process.pid,
        boundaryMessageId: "m",
      },
    },
  });
  expect(readRemoteWorkspace(side)).toBeUndefined();
  expect(
    (await manager.create(host, { parentId: id })).remoteWorkspace,
  ).toBeUndefined();
  await commitRemoteWorkspace(fork, off, { disconnected: false });
  await manager.update(id, { status: "archived" });
  expect(listRemoteGroups().map((g) => g.sessionId)).toEqual([fork]);
  closeDatabase();
  initDatabase({ dbPath: join(root, "session.db") });
  const restored = await restoreArchivedSession(id, {
    workspaceAvailable: false,
    nextDirectoryExists: false,
    defaultDirectory: "/fallback",
    now: Date.now(),
  });
  expect(restored.pendingWorkingDirectory).toBeUndefined();
  expect(restored.remoteWorkspace).toEqual(off);
  expect(readRemoteWorkspace(fork)).toEqual({ ...initial, accessVersion: 2 });
  await expect(
    commitRemoteWorkspace(fork, initial, { directories: [] }),
  ).rejects.toThrow("stale");
});

it("groups by filesystem and remote path regardless of aliases or hidden local paths", async () => {
  const first = await manager.create(host, {
    remoteWorkspace: initial,
    title: "needle",
  });
  const latest = await manager.create(host, {
    remoteWorkspace: createRemoteWorkspace(
      { ...target, host: "other-alias", user: "pi", port: 2222 },
      [web],
    ),
  });
  const second = await manager.create(host, {
    remoteWorkspace: createRemoteWorkspace(
      {
        ...target,
        expectedIdentity: { ...target.expectedIdentity, account: "service" },
      },
      [web],
    ),
  });
  await createDatabaseSessionStore().update(latest.id, {
    updatedAt: Date.now() + 5000,
  });
  getDatabase()
    .prepare(
      `INSERT INTO workspace_registry (scope_key, visibility, position, created_at, updated_at, last_opened_at)
    VALUES ('/srv/web','hidden',0,1,1,1)`,
    )
    .run();
  expect(listRemoteGroups().map((g) => g.sessionId)).toEqual([
    latest.id,
    second.id,
  ]);
  expect(
    listGlobalSessions().sessions.find((s) => s.id === first.id)
      ?.remoteWorkspace,
  ).toEqual(initial);
  expect(
    searchGlobalSessions({ query: "needle" }).hits[0]?.session.remoteWorkspace,
  ).toEqual(initial);
  const summary = remoteWorkspaceSummary(initial);
  expect(summary.label).toBe("lab");
  expect(listRemoteGroups()[0].label).toBe("pi@other-alias:2222");
  expect(
    remoteWorkspaceSummary(
      createRemoteWorkspace({ ...target, port: 22 }, [web]),
    ).label,
  ).toBe("lab:22");
  expect(JSON.stringify(summary)).not.toContain("SHA256");
  expect(summary.directories[0]?.groupId).toBe(listRemoteGroups()[0].groupId);
});

it("rejects malformed or mixed roots and deduplicates remote Windows paths on a POSIX host", async () => {
  expect(() => createRemoteWorkspace(target, [])).toThrow();
  expect(() =>
    createRemoteWorkspace(target, [{ path: "relative", key: "relative" }]),
  ).toThrow();
  const win = createRemoteWorkspace(target, [
    { path: "C:\\Repo", key: "c:\\repo" },
    { path: "C:\\repo", key: "c:\\repo" },
  ]);
  expect(win.directories).toHaveLength(1);
  await expect(
    manager.create("/srv/web", { remoteWorkspace: win }),
  ).rejects.toThrow();
  const { id } = await manager.create(host);
  getDatabase()
    .prepare("UPDATE session SET remote_workspace = ? WHERE id = ?")
    .run("{}", id);
  expect(() => readRemoteWorkspace(id)).toThrow("stale");
});

it("omits damaged SSH bindings from lists without treating them as local or hiding later pages", async () => {
  const db = getDatabase();
  const make = async (time: number, binding?: string): Promise<string> => {
    const { id } = await manager.create(host, { title: "needle" });
    db.prepare(
      "UPDATE session SET updated_at = ?, remote_workspace = ? WHERE id = ?",
    ).run(time, binding ?? null, id);
    return id;
  };
  const broken = await make(5, "{}");
  const truncated = await make(4, "{");
  const remote = await make(3, JSON.stringify(initial));
  const badTarget = await make(
    2,
    JSON.stringify({
      ...initial,
      target: { ...target, host: "-invalid" },
    }),
  );
  const local = await make(1);
  for (const id of [broken, truncated, badTarget]) {
    expect(() => readRemoteWorkspace(id)).toThrow();
    await expect(manager.get(id)).rejects.toThrow();
  }
  expect(listRemoteGroups().map((group) => group.sessionId)).toEqual([remote]);
  expect(await manager.getRecent(1)).toMatchObject([{ id: remote }]);
  await createDatabaseSessionStore().withTransaction(async (store) => {
    expect(await store.getRecent(1)).toMatchObject([{ id: remote }]);
    await expect(store.get(broken)).rejects.toThrow();
  });
  expect(await manager.listByProject("global", { limit: 1 })).toMatchObject([
    { id: remote },
  ]);
  expect(await manager.listByWorkingDirectory(host)).toMatchObject([
    { id: remote, remoteWorkspace: initial },
    { id: local },
  ]);
  const first = listGlobalSessions({ limit: 1 });
  expect(first.sessions).toMatchObject([
    { id: remote, remoteWorkspace: initial },
  ]);
  expect(first.nextCursor).toBeTruthy();
  const second = listGlobalSessions({ cursor: first.nextCursor, limit: 1 });
  expect(second.sessions).toMatchObject([{ id: local }]);
  expect(second.nextCursor).toBeUndefined();
  for (const order of ["asc", "desc"] as const) {
    const expected = order === "asc" ? [local, remote] : [remote, local];
    const query = { query: "needle", order, limit: 1 };
    const page = searchGlobalSessions(query);
    expect(page.hits.map((hit) => hit.session.id)).toEqual([expected[0]]);
    expect(page.nextCursor).toBeTruthy();
    const rest = searchGlobalSessions({ ...query, cursor: page.nextCursor });
    expect(rest.hits.map((hit) => hit.session.id)).toEqual([expected[1]]);
    expect(rest.nextCursor).toBeUndefined();
  }
});
