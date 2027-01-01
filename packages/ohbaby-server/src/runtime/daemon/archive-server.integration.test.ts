import * as nativeTerminal from "../../terminal/pty.js";
import { TerminalError } from "../../terminal/errors.js";
import { TerminalManager } from "../../terminal/terminal-manager.js";
import { GitSnapshotEngine } from "../../../../ohbaby-agent/src/snapshot/diff-engine.js";
import { once } from "node:events";
import WebSocket from "ws";
import type {
  TerminalInfo,
  UiGlobalSessionPage,
  UiMarkSessionSeenInput,
} from "ohbaby-sdk";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  KeyLockManager,
  cleanupDeletedSessionFiles,
  commitSessionWorkspaceMove,
  createWorkspaceRegistryStore,
  type DeletedSessionData,
  deleteActiveSession,
  prepareActiveDelete,
  deleteArchivedSession,
  recoverArchivedSessionShellJobs,
  getGlobalSession,
  listGlobalSessions,
  markSessionSeen,
  planSessionWorkspaceMove,
  restoreArchivedSession,
  searchGlobalSessions,
  resolveDefaultDirectory,
} from "ohbaby-agent";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
} from "../../../../ohbaby-agent/src/services/database/index.js";
import { createRemoteUiBackendClient } from "../../protocols/jsonrpc/client.js";
import {
  createDaemonHttpServer,
  type DaemonHttpServerHandle,
  type WorkspaceBackend,
} from "./server.js";

let root: string;
let workspace: string;
let server: DaemonHttpServerHandle;
const headers = { authorization: "Bearer test-token" };
const loadWorkspace = vi.fn();
const cleanupLog = vi.fn();
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ohbaby-archive-http-")));
  vi.stubEnv("OHBABY_HOME", join(root, "home"));
  vi.stubEnv("OHBABY_STORAGE_ROOT", join(root, "storage"));
  workspace = join(root, "workspace");
  await mkdir(workspace);
  initDatabase({ dbPath: join(root, "agent.db") });
  loadWorkspace.mockReset();
  cleanupLog.mockReset();
});
afterEach(async () => {
  await server.stop();
  vi.restoreAllMocks();
  closeDatabase();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
function add(
  id: string,
  status = "archived",
  parent: string | null = null,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO session (id, project_id, working_directory, workspace_directory, parent_id, title, status, created_at, updated_at, data) VALUES (?, 'global', ?, ?, ?, ?, ?, 1, 2, '{}')`,
    )
    .run(id, workspace, workspace, parent, id, status);
}
async function start(
  withRegistry = true,
  single = false,
  withCatalog = !single,
): Promise<void> {
  const backend = {
    dispose: vi.fn(),
    getLocalActiveRunId: () => Promise.resolve("run-A"),
    initialize: () => Promise.resolve(),
    markSessionSeen: ({
      sessionId,
      endedAt,
    }: UiMarkSessionSeenInput): Promise<void> =>
      markSessionSeen(sessionId, Date.parse(endedAt)),
    subscribeEvents: () => vi.fn(),
    subscribePermissionEvents: () => vi.fn(),
    getSessionIndex: () => Promise.resolve([]),
    getPermissionSnapshot: () =>
      Promise.resolve({
        permissionEpoch: "test",
        rootSessionId: null,
        permissionRevision: 0,
        requests: [],
      }),
    getSnapshot: () =>
      Promise.resolve({
        activeSessionId: null,
        permissions: [],
        runs: [],
        sessions: [],
        status: { kind: "idle" },
      }),
  } as unknown as WorkspaceBackend;
  server = createDaemonHttpServer({
    authToken: "test-token",
    backend,
    port: 0,
    scopeRoot: workspace,
    createWorkspaceBackend: single ? undefined : loadWorkspace,
    workspaceRegistry: withRegistry
      ? createWorkspaceRegistryStore()
      : undefined,
    sessionCatalog: !withCatalog
      ? undefined
      : {
          list: listGlobalSessions,
          markSeen: markSessionSeen,
          search: searchGlobalSessions,
          get: getGlobalSession,
          planMove: (id, directory, leaveTo) =>
            planSessionWorkspaceMove(id, directory, undefined, leaveTo),
          commitMove: commitSessionWorkspaceMove,
          restore: restoreArchivedSession,
          prepareActiveDelete,
          deleteActive: async (id, roots): Promise<DeletedSessionData> => {
            const result = await deleteActiveSession(id, roots);
            await cleanupDeletedSessionFiles(result, { log: cleanupLog });
            return result;
          },
          prepareDelete: recoverArchivedSessionShellJobs,
          delete: async (id) => {
            const result = await deleteArchivedSession(id);
            await cleanupDeletedSessionFiles(result, { log: cleanupLog });
            return result;
          },
        },
  });
  await server.start();
}
it("locates a running turn on a single backend with a catalog", async () => {
  add("chat", "active");
  await start(false, true, true);
  const response = await fetch(server.url + "/v1/sessions/chat/active-owner", {
    headers,
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    activeRun: { runId: "run-A", directory: workspace },
  });
});
it("shares one read mark between HTTP and remote terminal clients", async () => {
  add("web", "active");
  add("tui", "active");
  await start();
  const finish = (id: string, endedAt: number): void => {
    getDatabase()
      .prepare(
        "INSERT INTO run_ledger (run_id, session_id, trigger, status, created_at, ended_at) VALUES (?, ?, 'user', 'succeeded', 1, ?)",
      )
      .run(`${id}-${String(endedAt)}`, id, endedAt);
  };
  const unread = async (): Promise<readonly string[]> => {
    const response = await fetch(server.url + "/v1/sessions", { headers });
    const page = (await response.json()) as UiGlobalSessionPage;
    return page.sessions.filter(({ unread }) => unread).map(({ id }) => id);
  };
  finish("web", 1_000);
  finish("tui", 1_000);
  expect(await unread()).toHaveLength(2);

  const endedAt = new Date(1_000).toISOString();
  const marked = await fetch(server.url + "/v1/sessions/web/seen", {
    method: "POST",
    headers,
    body: JSON.stringify({ endedAt }),
  });
  expect(marked.status).toBe(200);
  expect(await unread()).toEqual(["tui"]);

  const remote = createRemoteUiBackendClient({
    authToken: "test-token",
    directory: workspace,
    port: Number(new URL(server.url).port),
  });
  await remote.markSessionSeen?.({ sessionId: "tui", endedAt });
  expect(await unread()).toEqual([]);
  await expect(
    remote.markSessionSeen?.({ sessionId: "tui", endedAt: "soon" }),
  ).rejects.toThrow("endedAt");
  finish("tui", 2_000);
  expect(await unread()).toEqual(["tui"]);
});
function saveWorkspaces(body: unknown): Promise<Response> {
  return fetch(server.url + "/v1/sessions/chat/workspace", {
    headers: { ...headers, "content-type": "application/json" },
    method: "POST",
    body: JSON.stringify(body),
  });
}

it("validates and replaces only explicitly submitted directories without loading additional instances", async () => {
  add("chat", "active");
  const b = join(root, "other");
  const child = join(workspace, "child");
  const alias = join(root, "alias");
  await mkdir(b);
  await mkdir(child);
  await symlink(
    workspace,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  const defaultDirectory = resolveDefaultDirectory();
  await mkdir(defaultDirectory, { recursive: true });
  await start();
  const replace = (directories: readonly string[]): Promise<Response> =>
    saveWorkspaces({
      workspaceDirectory: workspace,
      additionalWorkspaceDirectories: directories,
    });
  expect((await replace([alias, b, b, child])).status).toBe(200);
  const saved = getGlobalSession("chat");
  expect(saved?.additionalWorkspaceDirectories).toEqual([b, child]);
  expect(
    createWorkspaceRegistryStore()
      .list()
      .some((entry) => entry.scopeKey === b),
  ).toBe(false);
  for (const invalid of [null, [["/wrong"]], [12], [""], [defaultDirectory]]) {
    expect(
      (
        await saveWorkspaces({
          workspaceDirectory: workspace,
          additionalWorkspaceDirectories: invalid,
        })
      ).status,
    ).toBe(400);
  }
  expect(
    (
      await saveWorkspaces({
        workspaceDirectory: null,
        additionalWorkspaceDirectories: [b],
      })
    ).status,
  ).toBe(400);
  await rm(b, { recursive: true });
  const missing = await replace([b]);
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({
    error: { message: expect.stringContaining(b) as unknown },
  });
  expect(getGlobalSession("chat")).toEqual(saved);
  expect((await replace([])).status).toBe(200);
  expect(
    getGlobalSession("chat")?.additionalWorkspaceDirectories ?? [],
  ).toEqual([]);
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("accepts new aliases but never rebinds a retained workspace through a replacement symlink", async () => {
  add("chat", "active");
  const alias = join(root, "chosen"),
    b = join(root, "b"),
    c = join(root, "c"),
    d = join(root, "d");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await Promise.all([mkdir(b), mkdir(c), mkdir(d)]);
  await symlink(b, alias, linkType);
  await start();
  const replace = (
    additionalWorkspaceDirectories: string[],
  ): Promise<Response> =>
    saveWorkspaces({
      workspaceDirectory: workspace,
      additionalWorkspaceDirectories,
    });
  expect((await replace([alias])).status).toBe(200);
  const saved = getGlobalSession("chat");
  expect(saved?.additionalWorkspaceDirectories).toEqual([b]);
  await rm(b, { recursive: true });
  await symlink(d, b, linkType);
  const rejected = await replace([b, c]);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({
    error: {
      code: "directory-unavailable",
      message: expect.stringContaining(b) as unknown,
    },
  });
  expect((await saveWorkspaces({ workspaceDirectory: b })).status).toBe(400);
  expect(getGlobalSession("chat")).toEqual(saved);
  expect((await replace([c])).status).toBe(200);
  expect(getGlobalSession("chat")?.additionalWorkspaceDirectories).toEqual([c]);
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("rejects a redirected primary and uses the default route when detaching it", async () => {
  add("chat", "active");
  const d = join(root, "redirect");
  await mkdir(d);
  await start();
  await rm(workspace, { recursive: true });
  await symlink(
    d,
    workspace,
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(
    (
      await saveWorkspaces({
        workspaceDirectory: workspace,
        additionalWorkspaceDirectories: [],
      })
    ).status,
  ).toBe(400);
  expect((await saveWorkspaces({ workspaceDirectory: null })).status).toBe(200);
  const detached = getGlobalSession("chat");
  expect(detached?.workspaceDirectory).toBeUndefined();
  expect(detached?.pendingWorkingDirectory).toBe(resolveDefaultDirectory());
});

it("repairs a missing primary with legacy Move even if an additional directory is missing", async () => {
  add("chat", "active");
  const b = join(root, "b");
  const d = join(root, "d");
  await mkdir(b);
  await mkdir(d);
  await start();
  expect(
    (
      await saveWorkspaces({
        workspaceDirectory: workspace,
        additionalWorkspaceDirectories: [b],
      })
    ).status,
  ).toBe(200);
  await rm(workspace, { recursive: true });
  await rm(b, { recursive: true });
  expect((await saveWorkspaces({ workspaceDirectory: d })).status).toBe(200);
  expect(getGlobalSession("chat")).toMatchObject({
    workspaceDirectory: d,
    pendingWorkingDirectory: d,
    additionalWorkspaceDirectories: [b],
  });
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("does not transfer queued prompts on additional edits and rolls back a failed target load", async () => {
  add("chat", "active");
  const b = join(root, "b");
  await mkdir(b);
  const db = getDatabase();
  db.prepare(
    `INSERT INTO prompt_submission (prompt_id,client_request_id,scope_key,session_id,user_message_id,text,status,created_at,updated_at,owner_id,owner_pid,accepted_at,admission_order)
    VALUES('p','r',?,'chat','u','question','queued',1,1,'owner',?,1,1)`,
  ).run(workspace, process.pid);
  const queued = (): unknown =>
    db.prepare("SELECT * FROM prompt_submission WHERE prompt_id='p'").get();
  const original = queued();
  await start();
  expect(
    (
      await saveWorkspaces({
        workspaceDirectory: workspace,
        additionalWorkspaceDirectories: [b],
      })
    ).status,
  ).toBe(200);
  const saved = getGlobalSession("chat");
  expect(loadWorkspace).not.toHaveBeenCalled();
  expect(queued()).toEqual(original);
  loadWorkspace.mockRejectedValueOnce(
    new Error("fixture failed to load queue target"),
  );
  const failure = await saveWorkspaces({
    workspaceDirectory: b,
    additionalWorkspaceDirectories: [workspace],
  });
  expect(failure.ok).toBe(false);
  expect(loadWorkspace).toHaveBeenCalledTimes(1);
  expect(getGlobalSession("chat")).toEqual(saved);
  expect(queued()).toEqual(original);
});

it.each(["primary", "additional"])(
  "restores after the %s directory was deleted",
  async (missing) => {
    add("chat", "active");
    const b = join(root, "b");
    await mkdir(b);
    await start();
    expect(
      (
        await saveWorkspaces({
          workspaceDirectory: workspace,
          additionalWorkspaceDirectories: [b],
        })
      ).status,
    ).toBe(200);
    getDatabase()
      .prepare("UPDATE session SET status = 'archived' WHERE id = 'chat'")
      .run();
    const lost = missing === "primary" ? workspace : b;
    await rm(lost, { recursive: true });
    const result = await fetch(server.url + "/v1/sessions/chat/unarchive", {
      headers,
      method: "POST",
    });
    expect(result.status).toBe(200);
    const restored = getGlobalSession("chat");
    expect(restored?.workspaceDirectory).toBe(
      missing === "primary" ? undefined : workspace,
    );
    expect(restored?.additionalWorkspaceDirectories ?? []).toEqual(
      missing === "primary" ? [] : [b],
    );
    expect(loadWorkspace).not.toHaveBeenCalled();
  },
);

it("lists archived roots including hidden workspaces, paginates, and rejects invalid status", async () => {
  add("a");
  add("b");
  add("child", "archived", "a");
  add("active", "active");
  const registry = createWorkspaceRegistryStore();
  await registry.open(workspace);
  await registry.hide(workspace);
  await start();
  const get = (suffix: string): Promise<Response> =>
    fetch(`${server.url}/v1/sessions${suffix}`, { headers });
  const first = (await (
    await get("?status=archived&limit=1")
  ).json()) as UiGlobalSessionPage;
  expect(first.sessions.map((s: { id: string }) => s.id)).toEqual(["b"]);
  const second = (await (
    await get(`?status=archived&cursor=${first.nextCursor ?? ""}`)
  ).json()) as UiGlobalSessionPage;
  expect(second.sessions.map((s: { id: string }) => s.id)).toEqual(["a"]);
  expect(
    ((await (await get("")).json()) as UiGlobalSessionPage).sessions,
  ).toEqual([]);
  const invalid = await get("?status=foo");
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({
    error: { code: "INVALID_QUERY" },
  });
  expect(loadWorkspace).not.toHaveBeenCalled();
});
it.each([true, false])(
  "restores with registry=%s without loading an instance",
  async (withRegistry) => {
    add("root");
    const registry = createWorkspaceRegistryStore();
    await registry.open(workspace);
    await registry.hide(workspace);
    await start(withRegistry);
    const response = await fetch(`${server.url}/v1/sessions/root/unarchive`, {
      method: "POST",
      headers,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      session: {
        id: "root",
        status: "active",
        workspaceDirectory: workspace,
        workingDirectory: workspace,
      },
    });
    if (withRegistry) expect(registry.list()[0]?.visibility).toBe("visible");
    expect(loadWorkspace).not.toHaveBeenCalled();
  },
);
it("restores missing folders to Recents and stages the default directory", async () => {
  add("root");
  await rm(workspace, { recursive: true });
  await start();
  const archived = await fetch(server.url + "/v1/sessions?status=archived", {
    headers,
  });
  const old = ((await archived.json()) as UiGlobalSessionPage).sessions[0]
    .fileGeneration;
  expect(old).toEqual(expect.any(String));
  const response = await fetch(`${server.url}/v1/sessions/root/unarchive`, {
    method: "POST",
    headers,
  });
  expect(response.status).toBe(200);
  const restored = (await response.json()) as {
    session: { fileGeneration: string };
  };
  expect(restored.session.fileGeneration).toEqual(expect.any(String));
  expect(restored.session.fileGeneration).not.toBe(old);
  expect(restored).toMatchObject({
    session: {
      workspaceDirectory: null,
      pendingWorkingDirectory: resolveDefaultDirectory(),
    },
  });
  expect(loadWorkspace).not.toHaveBeenCalled();
});
it("enforces auth and lifecycle errors, then deletes a tree and its result files", async () => {
  add("root");
  add("child", "active", "root");
  add("active", "active");
  const report = join(
    root,
    "home",
    "sessions",
    "root",
    "subagents",
    "child",
    "execution.output",
  );
  await mkdir(join(root, "home", "sessions", "root", "subagents", "child"), {
    recursive: true,
  });
  await writeFile(report, "result");
  await start();
  for (const [method, suffix] of [
    ["POST", "/unarchive"],
    ["DELETE", ""],
  ]) {
    expect(
      (await fetch(`${server.url}/v1/sessions/root${suffix}`, { method }))
        .status,
    ).toBe(401);
    for (const [id, status, code] of [
      ["active", 409, "SESSION_NOT_ARCHIVED"],
      ["child", 409, "SESSION_NOT_ROOT"],
      ["missing", 404, "SESSION_NOT_FOUND"],
    ] as const) {
      const response = await fetch(`${server.url}/v1/sessions/${id}${suffix}`, {
        method,
        headers,
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    }
  }
  const response = await fetch(`${server.url}/v1/sessions/root`, {
    method: "DELETE",
    headers,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    ok: true,
    deletedSessionIds: ["root", "child"],
  });
  expect(getGlobalSession("root")).toBeNull();
  await expect(stat(report)).rejects.toMatchObject({ code: "ENOENT" });
  expect(getGlobalSession("active")).not.toBeNull();
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("permanently deletes only an idle active root and its descendants", async () => {
  add("chat", "active");
  add("child", "active", "chat");
  add("keep");
  await start();
  const request = (id: string): Promise<Response> =>
    fetch(server.url + "/v1/sessions/" + id + "/active", {
      method: "DELETE",
      headers,
    });
  expect(
    (await fetch(server.url + "/v1/sessions/chat/active", { method: "DELETE" }))
      .status,
  ).toBe(401);
  for (const [id, code] of [
    ["keep", "SESSION_ARCHIVED"],
    ["child", "SESSION_NOT_ROOT"],
  ] as const) {
    const response = await request(id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  const db = getDatabase();
  db.exec(
    "INSERT INTO run_ledger (run_id, session_id, trigger, status, created_at) VALUES ('busy','child','user','running',1)",
  );
  const close = vi.spyOn(TerminalManager.prototype, "closeForSession");
  const busy = await request("chat");
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({
    error: { code: "SESSION_RUNNING" },
  });
  expect(close).not.toHaveBeenCalled();
  expect(getGlobalSession("chat")?.status).toBe("active");
  db.exec("DELETE FROM run_ledger WHERE run_id='busy'");
  expect(await (await request("chat")).json()).toEqual({ ok: true });
  expect(close).toHaveBeenCalledWith("chat");
  expect(getGlobalSession("chat")).toBeNull();
  expect(getGlobalSession("child")).toBeNull();
  expect(getGlobalSession("keep")?.status).toBe("archived");
  expect((await request("chat")).status).toBe(404);
});

it("rejects busy archived deletion and tolerates post-commit cleanup failures", async () => {
  add("root");
  const db = getDatabase();
  db.exec(
    "INSERT INTO run_ledger (run_id, session_id, trigger, status, created_at) VALUES ('busy', 'root', 'user', 'running', 1)",
  );
  await start();
  const request = (): Promise<Response> =>
    fetch(`${server.url}/v1/sessions/root`, { method: "DELETE", headers });
  const busy = await request();
  expect(busy.status).toBe(409);
  expect(await busy.json()).toMatchObject({
    error: { code: "SESSION_RUNNING" },
  });
  db.exec(
    "UPDATE run_ledger SET status = 'succeeded'; INSERT INTO snapshot_checkpoint (checkpoint_id, session_id, turn_id, workdir, created_at) VALUES ('cp', 'root', 'turn', '/gone', 1)",
  );
  vi.spyOn(GitSnapshotEngine.prototype, "dropRef").mockRejectedValue(
    new Error("injected cleanup failure"),
  );
  const deleted = await request();
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toMatchObject({ deletedSessionIds: ["root"] });
  expect(getGlobalSession("root")).toBeNull();
  expect(cleanupLog).toHaveBeenCalledOnce();
});

async function openTerminal(
  sessionId: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${server.url}/v1/terminals`, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ cols: 80, rows: 24, sessionId }),
  });
}

it("requires auth before reporting unavailable session features in a single workspace", async () => {
  await start(false, true);
  const url = `${server.url}/v1/sessions/root/archive-impact`;
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers })).status).toBe(501);
  expect((await openTerminal("root")).status).toBe(501);
});

it("counts only regular scratch files for active and archived roots", async () => {
  add("root");
  add("active", "active");
  add("child", "archived", "root");
  add("side");
  getDatabase().exec(
    `UPDATE session SET data = '{"sideChat":{"mainSessionId":"root"}}' WHERE id = 'side'`,
  );
  const scratch = join(root, "home", "sessions", "root", "scratch");
  await start();
  const impact = (id: string): Promise<Response> =>
    fetch(`${server.url}/v1/sessions/${id}/archive-impact`, { headers });
  for (const [id, status, code] of [
    ["child", 409, "SESSION_NOT_ROOT"],
    ["side", 409, "SESSION_NOT_ROOT"],
    ["missing", 404, "SESSION_NOT_FOUND"],
  ] as const) {
    const response = await impact(id);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  expect(await (await impact("active")).json()).toEqual({
    scratchFileCount: 0,
  });
  expect(await (await impact("root")).json()).toEqual({ scratchFileCount: 0 });
  await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(join(scratch, "sub"), { recursive: true });
  await writeFile(join(scratch, "sub", "nested"), "nested");
  await writeFile(join(scratch, "visible"), "visible");
  await writeFile(join(workspace, "outside"), "outside");
  await symlink(
    workspace,
    join(scratch, "redirect"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await (await impact("root")).json()).toEqual({ scratchFileCount: 2 });
  expect(loadWorkspace).not.toHaveBeenCalled();
});

it("starts fresh session terminals in separate scratch roots and closes only the deleted owner's terminals", async () => {
  add("first", "active");
  add("second", "active");
  add("archived");
  getDatabase()
    .prepare(
      "UPDATE session SET workspace_directory = NULL, working_directory = ? WHERE status = 'active'",
    )
    .run(resolveDefaultDirectory());
  await start();
  for (const [id, status, code] of [
    ["missing", 404, "SESSION_NOT_FOUND"],
    ["archived", 409, "SESSION_ARCHIVED"],
  ] as const) {
    const response = await openTerminal(id);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  for (const sessionId of ["first", "second"]) {
    const response = await openTerminal(sessionId, {
      "x-ohbaby-directory": "%broken",
      "x-ohbaby-directory-encoding": "percent-utf8",
    });
    expect(response.status).toBe(201);
    const { terminal } = (await response.json()) as { terminal: TerminalInfo };
    const scratch = join(root, "home", "sessions", sessionId, "scratch");
    expect(terminal).toMatchObject({ sessionId, directory: scratch });
    const socket = new WebSocket(
      `${server.url.replace("http:", "ws:")}/v1/terminals/${terminal.id}/attach?sessionId=${sessionId}`,
      [
        `ohbaby.bearer.${Buffer.from("test-token").toString("base64url")}`,
        "ohbaby.terminal.v1",
      ],
    );
    try {
      await once(socket, "message");
      const command =
        process.platform === "win32"
          ? `Set-Content -Path result.csv -Value '${sessionId}' -Encoding ascii\r`
          : `echo '${sessionId}' > result.csv\r`;
      socket.send(JSON.stringify({ type: "input", data: command }));
      await expect
        .poll(
          async () =>
            (
              await readFile(join(scratch, "result.csv"), "utf8").catch(
                () => "",
              )
            ).trim(),
          { timeout: 10_000 },
        )
        .toBe(sessionId);
    } finally {
      socket.close();
    }
  }
  getDatabase()
    .prepare(
      "UPDATE session SET workspace_directory = ?, pending_working_directory = ? WHERE id = 'first'",
    )
    .run(workspace, workspace);
  const moved = await openTerminal("first");
  expect(moved.status).toBe(201);
  expect(await moved.json()).toMatchObject({
    terminal: { sessionId: "first", directory: workspace },
  });
  getDatabase().exec(
    "UPDATE session SET status = 'archived' WHERE id = 'first'",
  );
  const result = await fetch(`${server.url}/v1/sessions/first`, {
    method: "DELETE",
    headers,
  });
  expect(result.status).toBe(200);
  const remaining = (await (
    await fetch(`${server.url}/v1/terminals?sessionId=second`, { headers })
  ).json()) as { terminals: TerminalInfo[] };
  expect(remaining.terminals.map((t) => t.sessionId)).toEqual(["second"]);
  await expect(
    stat(join(root, "home", "sessions", "first")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await readFile(
      join(root, "home", "sessions", "second", "scratch", "result.csv"),
      "utf8",
    ),
  ).toContain("second");
  expect(loadWorkspace).not.toHaveBeenCalled();
}, 25000);

it("drains a pending owner spawn before deleting and preserves the files on an unconfirmed close", async () => {
  add("pending", "active");
  getDatabase()
    .prepare(
      "UPDATE session SET workspace_directory = NULL, working_directory = ? WHERE id = 'pending'",
    )
    .run(resolveDefaultDirectory());
  await start();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const create = nativeTerminal.createTerminalPty;
  const spawning = vi
    .spyOn(nativeTerminal, "createTerminalPty")
    .mockImplementationOnce(async (options) => {
      await gate;
      return create(options);
    });
  const creating = openTerminal("pending");
  await expect.poll(() => spawning.mock.calls.length).toBe(1);
  getDatabase().exec(
    "UPDATE session SET status = 'archived' WHERE id = 'pending'",
  );
  const scratch = join(root, "home", "sessions", "pending", "scratch");
  await writeFile(join(scratch, "result.csv"), "still here");
  const remove = (): Promise<Response> =>
    fetch(`${server.url}/v1/sessions/pending`, { method: "DELETE", headers });
  const close = vi
    .spyOn(TerminalManager.prototype, "closeForSession")
    .mockRejectedValueOnce(
      new TerminalError("TERMINAL_CLOSE_FAILED", "unconfirmed", 500),
    );
  const locks = vi.spyOn(KeyLockManager.prototype, "exclusive");
  const deletion = remove();
  try {
    await expect
      .poll(() => locks.mock.calls.some(([id]) => id === "pending"))
      .toBe(true);
    expect(close).not.toHaveBeenCalled();
  } finally {
    resume();
  }
  expect((await creating).status).toBe(201);
  const failed = await deletion;
  expect(failed.status).toBe(500);
  expect(await failed.json()).toMatchObject({
    error: { code: "TERMINAL_CLOSE_FAILED" },
  });
  expect(getGlobalSession("pending")?.status).toBe("archived");
  expect(await readFile(join(scratch, "result.csv"), "utf8")).toBe(
    "still here",
  );
  close.mockRestore();
  expect((await remove()).status).toBe(200);
  await expect(stat(scratch)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await (await fetch(`${server.url}/v1/terminals`, { headers })).json(),
  ).toMatchObject({ terminals: [] });
});
