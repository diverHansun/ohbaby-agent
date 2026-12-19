import { DatabaseShellJobStore } from "../../shell-jobs/store.js";
import { shellJobFixture } from "../../shell-jobs/fixtures/shell-job.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../database/index.js";
import { readSessionRow } from "./database-store.js";
import {
  deleteActiveSession,
  deleteArchivedSession,
  restoreArchivedSession,
} from "./archive.js";
import { listGlobalSessions } from "./global-query.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ohbaby-archive-"));
  initDatabase({ dbPath: join(root, "agent.db") });
});
afterEach(async () => {
  closeDatabase();
  await rm(root, { recursive: true, force: true });
});
function addSession(
  id: string,
  parent: string | null = null,
  status = "archived",
): void {
  getDatabase()
    .prepare(
      `INSERT INTO session
    (id, project_id, working_directory, workspace_directory, pending_working_directory, parent_id, title, status, created_at, updated_at, data)
    VALUES (?, 'global', '/work', '/workspace', '/next', ?, ?, ?, 1, 2, '{}')`,
    )
    .run(id, parent, id, status);
}
const restoreInput = {
  workspaceAvailable: true,
  nextDirectoryExists: true,
  defaultDirectory: "/default",
  now: 100,
};

it("does not interrupt a shell job or queued subagent to delete a chat", async () => {
  addSession("root", null, "active");
  const db = getDatabase();
  const store = new DatabaseShellJobStore();
  await store.insert(
    shellJobFixture({
      jobId: "busy",
      sessionId: "root",
      rootSessionId: "root",
      status: "running",
      settledAt: null,
    }),
  );
  await expect(deleteActiveSession("root", ["root"])).rejects.toMatchObject({
    code: "SESSION_RUNNING",
  });
  expect(store.listUnsettled("root")).toHaveLength(1);
  db.exec("DELETE FROM shell_job WHERE job_id='busy'");
  db.exec(`INSERT INTO subagent_execution (execution_id, request_id, parent_session_id, requester_scope_id, requester_run_id, root_session_id, root_run_id, subagent_id, mode, prompt, created_at, status, updated_at, artifact, delivery)
    VALUES ('e','req','root','scope','run','root','run','agent','background','hello',1,'queued',1,'{}','{}')`);
  await expect(deleteActiveSession("root", ["root"])).rejects.toMatchObject({
    code: "SESSION_RUNNING",
  });
  expect(readSessionRow(db, "root")?.status).toBe("active");
});

describe("archived session lifecycle", () => {
  it("preserves archived data while shell cleanup is unresolved or explicitly releases tracking", async () => {
    addSession("root");
    const store = new DatabaseShellJobStore();
    await store.insert(
      shellJobFixture({
        jobId: "unresolved",
        sessionId: "root",
        rootSessionId: "root",
        status: "lost",
        cleanup: "unconfirmed",
        settledAt: null,
      }),
    );
    await expect(deleteArchivedSession("root")).rejects.toThrow(
      "Shell resource cleanup is unconfirmed",
    );
    expect(readSessionRow(getDatabase(), "root")).not.toBeNull();
    await store.update("unresolved", { trackingReleasedAt: Date.now() });
    await deleteArchivedSession("root");
    expect(readSessionRow(getDatabase(), "root")).toBeNull();
  });

  it.each([
    [true, true, "/workspace", "/next"],
    [false, true, undefined, "/next"],
    [true, false, "/workspace", "/workspace"],
    [false, false, undefined, "/default"],
  ] as const)(
    "restores with workspace=%s and next directory=%s",
    async (
      workspaceAvailable,
      nextDirectoryExists,
      workspaceDirectory,
      pendingWorkingDirectory,
    ) => {
      addSession("root");
      getDatabase()
        .prepare(
          "UPDATE session SET additional_workspace_directories = ? WHERE id = 'root'",
        )
        .run(JSON.stringify(["/missing"]));
      const session = await restoreArchivedSession("root", {
        ...restoreInput,
        workspaceAvailable,
        nextDirectoryExists,
      });
      expect(session).toMatchObject({
        status: "active",
        updatedAt: 100,
        workingDirectory: "/work",
        pendingWorkingDirectory,
      });
      expect(session.workspaceDirectory).toBe(workspaceDirectory);
      expect(session.additionalWorkspaceDirectories ?? []).toEqual(
        workspaceAvailable ? ["/missing"] : [],
      );
      if (!workspaceAvailable)
        expect(
          getDatabase()
            .prepare(
              "SELECT additional_workspace_directories FROM session WHERE id = 'root'",
            )
            .get(),
        ).toEqual({ additional_workspace_directories: null });
    },
  );

  it.each(["restore", "delete"])(
    "%s rejects missing, active and child sessions without mutations",
    async (operation) => {
      addSession("root", null, "active");
      addSession("child", "root");
      const before = getDatabase().prepare("SELECT * FROM session").all();
      for (const [id, code] of [
        ["missing", "SESSION_NOT_FOUND"],
        ["root", "SESSION_NOT_ARCHIVED"],
        ["child", "SESSION_NOT_ROOT"],
      ]) {
        const result =
          operation === "restore"
            ? restoreArchivedSession(id, restoreInput)
            : deleteArchivedSession(id);
        await expect(result).rejects.toMatchObject({ code });
      }
      expect(getDatabase().prepare("SELECT * FROM session").all()).toEqual(
        before,
      );
    },
  );

  it("lists archived roots in hidden workspaces with stable pagination", () => {
    addSession("a");
    addSession("b");
    addSession("child", "a");
    addSession("active", null, "active");
    getDatabase().exec(
      `INSERT INTO workspace_registry VALUES ('/workspace', 'hidden', 0, 1, 1, 1)`,
    );
    const first = listGlobalSessions({ status: "archived", limit: 1 });
    expect(first.sessions.map((s) => s.id)).toEqual(["b"]);
    const second = listGlobalSessions({
      status: "archived",
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.sessions.map((s) => s.id)).toEqual(["a"]);
    expect(second.nextCursor).toBeUndefined();
    expect(listGlobalSessions().sessions).toEqual([]);
  });

  it("deletes the entire tree and all dependent records, preserving unrelated data", async () => {
    addSession("root");
    addSession("child", "root", "active");
    addSession("grandchild", "child", "active");
    addSession("unrelated");
    const db = getDatabase();
    for (const id of ["root", "child", "grandchild", "unrelated"]) {
      db.prepare(
        "INSERT INTO message (id, session_id, role, created_at, updated_at, data) VALUES (?, ?, 'user', 1, 1, '{}')",
      ).run(id, id);
      db.prepare(
        "INSERT INTO part (id, message_id, session_id, type, created_at, updated_at, data) VALUES (?, ?, ?, 'text', 1, 1, '{}')",
      ).run(id, id, id);
      db.prepare(
        "INSERT INTO run_ledger (run_id, session_id, trigger, status, created_at) VALUES (?, ?, 'user', 'succeeded', 1)",
      ).run(id, id);
      db.prepare(
        "INSERT INTO current_run_input (input_id, run_id, session_id, source, source_id, message_id, accepted_at, data) VALUES (?, ?, ?, 'user-steer', ?, ?, 1, '{}')",
      ).run(id, id, id, id, id);
      db.prepare("INSERT INTO current_run_request_owner VALUES (?, ?)").run(
        id,
        id,
      );
      db.prepare(
        "INSERT INTO snapshot_checkpoint (checkpoint_id, session_id, run_id, turn_id, workdir, created_at) VALUES (?, ?, ?, 'turn', '/work', 1)",
      ).run(id, id, id);
      db.prepare(
        "INSERT INTO snapshot_patch (patch_id, checkpoint_id, created_at) VALUES (?, ?, 1)",
      ).run(id, id);
      for (const provider of ["active-work", "scratch-manifest"]) {
        db.prepare(
          "INSERT INTO app_state(scope,key,value,updated_at) VALUES('reminder-empty-sample',?,'{}',1)",
        ).run(JSON.stringify([id, null, "c1", provider]));
      }
      db.prepare("INSERT INTO goal_record VALUES (?, 1, 1, '{}')").run(id);
      db.prepare(
        `INSERT INTO prompt_submission (prompt_id, scope_key, session_id, user_message_id, text, status, created_at, updated_at, accepted_at, admission_order) VALUES (?, '/work', ?, ?, 'hello', 'retained', 1, 1, 1, 1)`,
      ).run(id, id, id);
      db.prepare(
        "INSERT INTO prompt_resubmission VALUES ('/work', ?, ?, 'hello', '{}')",
      ).run(id, id);
      db.prepare(
        `INSERT INTO subagent_instance (subagent_id, session_id, context_scope_id, parent_session_id, role, initial_prompt, created_at, updated_at) VALUES (?, 'unrelated', ?, ?, 'agent', 'hello', 1, 1)`,
      ).run(id, id, id);
      db.prepare(
        `INSERT INTO subagent_execution (execution_id, request_id, parent_session_id, requester_scope_id, requester_run_id, root_session_id, root_run_id, subagent_id, mode, prompt, created_at, status, child_session_id, updated_at, artifact, delivery) VALUES (?, ?, ?, 'scope', ?, ?, 'run', 'agent', 'background', 'hello', 1, 'completed', ?, 1, '{}', '{}')`,
      ).run(
        id,
        id,
        id === "child" ? "unrelated" : id,
        id,
        id === "child" ? "root" : "unrelated",
        id === "grandchild" ? "grandchild" : "unrelated",
      );
    }
    const result = await deleteArchivedSession("root", db);
    expect([...result.sessionIds].sort()).toEqual([
      "child",
      "grandchild",
      "root",
    ]);
    expect(result.checkpoints).toHaveLength(3);
    expect(
      db
        .prepare<{ key: string }>(
          "SELECT key FROM app_state WHERE scope='reminder-empty-sample' ORDER BY key",
        )
        .all()
        .map((row) => JSON.parse(row.key) as unknown),
    ).toEqual([
      ["unrelated", null, "c1", "active-work"],
      ["unrelated", null, "c1", "scratch-manifest"],
    ]);
    for (const table of [
      "session",
      "message",
      "part",
      "run_ledger",
      "current_run_input",
      "current_run_request_owner",
      "snapshot_checkpoint",
      "snapshot_patch",
      "goal_record",
      "prompt_submission",
      "prompt_resubmission",
      "subagent_instance",
      "subagent_execution",
    ]) {
      expect(
        db.prepare(`SELECT count(*) AS count FROM ${table}`).get(),
        table,
      ).toEqual({ count: 1 });
    }
    expect(readSessionRow(db, "unrelated")?.status).toBe("archived");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("rolls back the whole deletion if a database write fails", async () => {
    addSession("root");
    getDatabase().exec(
      "INSERT INTO goal_record VALUES ('root', 1, 1, '{}'); CREATE TRIGGER reject_delete BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    );
    await expect(deleteArchivedSession("root")).rejects.toThrow("injected");
    expect(readSessionRow(getDatabase(), "root")).not.toBeNull();
    expect(
      getDatabase().prepare("SELECT * FROM goal_record").all(),
    ).toHaveLength(1);
  });

  it.each(["run", "queued", "starting"])(
    "refuses deletion of legacy archived sessions with %s work",
    async (kind) => {
      addSession("root");
      addSession("child", "root", "active");
      const db = getDatabase();
      if (kind === "run")
        db.exec(
          "INSERT INTO run_ledger (run_id, session_id, trigger, status, created_at) VALUES ('busy', 'child', 'user', 'running', 1)",
        );
      else
        db.prepare(
          "INSERT INTO prompt_submission (prompt_id, scope_key, session_id, user_message_id, text, status, created_at, updated_at, accepted_at, admission_order) VALUES ('p', '/other', 'root', 'm', '', ?, 1, 1, 1, 1)",
        ).run(kind);
      await expect(deleteArchivedSession("root", db)).rejects.toMatchObject({
        name: "SessionRunBusyError",
      });
      expect(readSessionRow(db, "root")).not.toBeNull();
    },
  );
});

it("deletes more descendants than a bound SQL parameter list would allow", async () => {
  addSession("root");
  const db = getDatabase();
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let index = 0; index < 1200; index += 1)
      addSession(`child-${String(index)}`, "root", "active");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const result = await deleteArchivedSession("root", db);
  expect(result.sessionIds).toHaveLength(1201);
  expect(db.prepare("SELECT count(*) AS count FROM session").get()).toEqual({
    count: 0,
  });
});

it("keeps session storage through restore and removes only the permanently deleted owner tree", async () => {
  const fs = await import("node:fs/promises");
  const { cleanupDeletedSessionFiles } = await import("./archive-files.js");
  addSession("owner");
  addSession("child", "owner", "active");
  addSession("other");
  const sessions = join(root, "sessions");
  for (const id of ["owner", "other"])
    for (const dir of ["scratch", "subagents", "tool-results"]) {
      await fs.mkdir(join(sessions, id, dir), { recursive: true });
      await fs.writeFile(join(sessions, id, dir, "keep.txt"), "keep");
    }
  await fs.writeFile(join(root, "project.txt"), "project");
  await restoreArchivedSession("owner", restoreInput);
  expect(
    await fs.readFile(join(sessions, "owner", "scratch", "keep.txt"), "utf8"),
  ).toBe("keep");
  getDatabase()
    .prepare("UPDATE session SET status = 'archived' WHERE id = 'owner'")
    .run();
  const result = await deleteArchivedSession("owner");
  await cleanupDeletedSessionFiles(result, {
    sessionStorageRoot: sessions,
    snapshotRoot: root,
    log: () => {
      throw new Error("unexpected cleanup failure");
    },
  });
  expect(readSessionRow(getDatabase(), "owner")).toBeNull();
  await expect(fs.stat(join(sessions, "owner"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    await fs.readFile(join(sessions, "other", "scratch", "keep.txt"), "utf8"),
  ).toBe("keep");
  expect(await fs.readFile(join(root, "project.txt"), "utf8")).toBe("project");
});

it("keeps database deletion committed when storage cleanup fails", async () => {
  const { cleanupDeletedSessionFiles } = await import("./archive-files.js");
  addSession("owner");
  const result = await deleteArchivedSession("owner");
  const failures: unknown[] = [];
  await cleanupDeletedSessionFiles(result, {
    sessionStorageRoot: join(root, "invalid\0directory"),
    snapshotRoot: root,
    log: (error) => failures.push(error),
  });
  expect(readSessionRow(getDatabase(), "owner")).toBeNull();
  expect(failures).toEqual([
    expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }),
  ]);
});
