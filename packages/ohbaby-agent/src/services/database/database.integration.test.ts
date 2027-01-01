import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeDatabase,
  closeDatabaseIfCurrent,
  type DatabaseConnection,
  DatabaseBusyError,
  DatabaseNotInitializedError,
  DatabaseNewerThanProgramError,
  getDatabase,
  initDatabase,
  MigrationError,
  runWithBusyRetry,
  schema,
  withTransaction,
  type MigrationDefinition,
  type SyncTransactionCallback,
} from "./index.js";
import { NodeSqliteConnection } from "./connection.js";
import { INITIAL_MIGRATIONS } from "./migrations.js";
import { listGlobalSessions } from "../session/global-query.js";

const cleanupPaths: string[] = [];

async function tempDbPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ohbaby-db-"));
  cleanupPaths.push(directory);
  return join(directory, "agent.db");
}

afterEach(async () => {
  closeDatabase();
  await Promise.all(
    cleanupPaths
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("services/database", () => {
  it("throws a clear error when getDatabase is used before initialization", () => {
    expect(() => getDatabase()).toThrow(DatabaseNotInitializedError);
  });

  it("closes the active database when a test hook passes its context", (context) => {
    initDatabase({ dbPath: ":memory:" });
    const cleanup: (task: typeof context) => void = closeDatabase;
    cleanup(context);
    expect(() => getDatabase()).toThrow(DatabaseNotInitializedError);
  });

  it("only closes the expected connection, even after reopening the same path", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });
    const first = getDatabase();
    closeDatabaseIfCurrent(first);
    expect(() => getDatabase()).toThrow(DatabaseNotInitializedError);
    initDatabase({ dbPath });
    const second = getDatabase();
    closeDatabaseIfCurrent(first);
    expect(getDatabase()).toBe(second);
    expect(second.prepare("SELECT 1 AS value").get()).toEqual({ value: 1 });
    closeDatabaseIfCurrent(second);
    expect(() => getDatabase()).toThrow(DatabaseNotInitializedError);
  });

  it("refuses to apply any migrations when the database records an unknown version", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath, migrations: INITIAL_MIGRATIONS.slice(0, 1) });
    getDatabase()
      .prepare("INSERT INTO migration(version, applied_at) VALUES (?, ?)")
      .run("999_future", 0);
    closeDatabase();

    expect(() => {
      initDatabase({ dbPath });
    }).toThrow(DatabaseNewerThanProgramError);
    expect(() => {
      initDatabase({ dbPath });
    }).toThrow(/999_future.*ohbaby update/);
    expect(() => getDatabase()).toThrow(DatabaseNotInitializedError);

    const db = new NodeSqliteConnection(dbPath);
    try {
      expect(
        db.prepare("SELECT version FROM migration ORDER BY version").all(),
      ).toEqual([{ version: "001_initial" }, { version: "999_future" }]);
    } finally {
      db.close();
    }
  });

  it("initializes a file database with pragma settings and the initial schema", async () => {
    const dbPath = await tempDbPath();

    initDatabase({ dbPath });

    const db = getDatabase();
    expect(
      db.pragma<{ journal_mode: string }>("journal_mode")[0]?.journal_mode,
    ).toBe("wal");
    expect(
      db.pragma<{ foreign_keys: number }>("foreign_keys")[0]?.foreign_keys,
    ).toBe(1);
    expect(
      db.pragma<{ busy_timeout: number }>("busy_timeout")[0]?.busy_timeout,
    ).toBe(25);
    expect(
      db
        .prepare<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(schema.session.tableName),
    ).toEqual({ name: "session" });
    expect(
      db
        .prepare<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("scheduler_job"),
    ).toBeUndefined();
  });

  it("adds nullable naming metadata while an old connection keeps its prepared read and writes", async () => {
    const dbPath = await tempDbPath();
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter((m) => m.version < "023"),
    });
    const old = new NodeSqliteConnection(dbPath);
    const read = old.prepare<{ text: string }>(
      "SELECT text FROM prompt_submission WHERE prompt_id = ?",
    );
    const insert = old.prepare(
      "INSERT INTO prompt_submission(prompt_id,client_request_id,scope_key,session_id,user_message_id,text,status,created_at,updated_at,accepted_at,admission_order) VALUES(?,?,'/w','s',?,?,'queued',1,1,1,1)",
    );
    try {
      old
        .prepare(
          "INSERT INTO session(id,project_id,project_root,title,status,created_at,updated_at,data) VALUES('s','p','/w','Existing title','active',1,1,'{}')",
        )
        .run();
      insert.run("before", "before", "m-before", "original text");
      closeDatabase();
      initDatabase({ dbPath });
      expect(read.get("before")).toEqual({ text: "original text" });
      insert.run("after", "after", "m-after", "old writer still works");
      expect(
        getDatabase()
          .prepare<{
            naming_source: string | null;
          }>(
            "SELECT naming_source FROM prompt_submission WHERE prompt_id='after'",
          )
          .get()?.naming_source,
      ).toBeNull();
      expect(
        getDatabase()
          .prepare<{ title: string }>("SELECT title FROM session WHERE id='s'")
          .get()?.title,
      ).toBe("Existing title");
      expect(
        old
          .prepare<{
            status: string;
          }>("SELECT status FROM prompt_submission WHERE prompt_id='before'")
          .get()?.status,
      ).toBe("queued");
    } finally {
      old.close();
    }
  });

  it("adds nullable non-unique resend parents without rewriting old prompt identity or content", async () => {
    const dbPath = await tempDbPath();
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter(
        (migration) => migration.version < "024",
      ),
    });
    getDatabase()
      .prepare(
        "INSERT INTO session(id,project_id,project_root,title,status,created_at,updated_at,data) VALUES('s','p','/w','Existing','active',1,1,'{}')",
      )
      .run();
    getDatabase()
      .prepare(
        "INSERT INTO prompt_submission(prompt_id,client_request_id,scope_key,session_id,user_message_id,text,status,created_at,updated_at,accepted_at,admission_order) VALUES('old','old','/w','s','old-message','Original','queued',1,1,1,1)",
      )
      .run();
    closeDatabase();
    initDatabase({ dbPath });
    expect(
      getDatabase()
        .prepare(
          "SELECT prompt_id,user_message_id,text,resend_of_prompt_id FROM prompt_submission WHERE prompt_id='old'",
        )
        .get(),
    ).toEqual({
      prompt_id: "old",
      user_message_id: "old-message",
      text: "Original",
      resend_of_prompt_id: null,
    });
    const insert = getDatabase().prepare(
      "INSERT INTO prompt_submission(prompt_id,client_request_id,scope_key,session_id,user_message_id,text,status,created_at,updated_at,accepted_at,admission_order,resend_of_prompt_id) VALUES(?,?,'/w','s',?,'Original','queued',2,2,2,?,'old')",
    );
    insert.run("first", "resend:first", "first-message", 2);
    insert.run("second", "resend:second", "second-message", 3);
    expect(
      getDatabase()
        .prepare(
          "SELECT prompt_id FROM prompt_submission WHERE resend_of_prompt_id='old' ORDER BY admission_order",
        )
        .all(),
    ).toEqual([{ prompt_id: "first" }, { prompt_id: "second" }]);
  });

  it("records migrations only once across repeated initialization", async () => {
    const dbPath = await tempDbPath();

    initDatabase({ dbPath });
    initDatabase({ dbPath });

    const rows = getDatabase()
      .prepare<{
        version: string;
      }>(`SELECT version FROM ${schema.migration.tableName} ORDER BY version`)
      .all();
    expect(rows).toEqual([
      { version: "001_initial" },
      { version: "002_part_order_unique" },
      { version: "003_app_state" },
      { version: "004_drop_scheduler_job" },
      { version: "005_snapshot_git_sidecar" },
      { version: "006_run_owner" },
      { version: "007_goal_record" },
      { version: "008_subagent_instance" },
      { version: "009_run_ledger_context_scope" },
      { version: "010_message_context_scope" },
      { version: "011_subagent_instance_owner" },
      { version: "012_subagent_instance_current_input" },
      { version: "013_workspace_registry" },
      { version: "014_prompt_submission" },
      { version: "015_prompt_submission_idempotency_lease" },
      { version: "016_prompt_submission_reasoning" },
      { version: "017_message_recovery_pages" },
      { version: "018_subagent_execution" },
      { version: "019_current_run_input" },
      { version: "020_final_step_steer_admission" },
      { version: "021_subagent_delegation_identity" },
      { version: "022_retained_prompt_admission" },
      { version: "023_prompt_naming_source" },
      { version: "024_prompt_resend_parent" },
      { version: "025_session_project_binding" },
      { version: "026_session_workspace_naming" },
      { version: "027_prompt_submission_model_entry" },
      { version: "028_subagent_message_input" },
      { version: "029_message_rewind" },
      { version: "030_subagent_goal_ownership" },
      { version: "031_shell_job" },
      { version: "032_background_task_input" },
      { version: "033_shell_job_promoted_at" },
      { version: "034_prompt_images" },
      { version: "035_history_fts" },
      { version: "036_file_history" },
      { version: "037_session_additional_workspaces" },
      { version: "038_shell_job_terminated_children" },
      { version: "039_remote_shell_job" },
      { version: "040_remote_write" },
      { version: "041_remote_workspace" },
      { version: "042_session_seen_turn" },
    ]);
  });

  it("keeps existing shell jobs and their modes when adding promotion timestamps", async () => {
    const dbPath = await tempDbPath();
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter(
        (migration) => migration.version < "033",
      ),
    });
    getDatabase().exec(`
      INSERT INTO session(id,project_id,working_directory,title,status,created_at,updated_at,data)
      VALUES('s','p','/tmp','test','active',1,1,'{}');
      INSERT INTO shell_job(job_id,session_id,root_session_id,mode,command,cwd,shell,created_at)
      VALUES('old','s','s','background','sleep','/tmp','/bin/sh',1);
    `);

    closeDatabase();
    initDatabase({ dbPath });

    expect(
      getDatabase()
        .prepare("SELECT mode, promoted_at FROM shell_job WHERE job_id = 'old'")
        .get(),
    ).toEqual({
      mode: "background",
      promoted_at: null,
    });
  });

  it("upgrades 035 sessions with empty file history and nullable rewind state", async () => {
    const dbPath = await tempDbPath();
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter(({ version }) => version < "036"),
    });
    getDatabase()
      .exec(`INSERT INTO session(id,project_id,working_directory,created_at,updated_at)
      VALUES ('legacy','project','/tmp',1,1)`);
    closeDatabase();
    initDatabase({ dbPath });
    const db = getDatabase();
    expect(
      db
        .prepare(
          "SELECT id, rewind_notice, rewind_undo, rewind_writer_pid FROM session",
        )
        .all(),
    ).toEqual([
      {
        id: "legacy",
        rewind_notice: null,
        rewind_undo: null,
        rewind_writer_pid: null,
      },
    ]);
    expect(db.prepare("SELECT * FROM file_history").all()).toEqual([]);
    expect(
      db.prepare("PRAGMA index_info(idx_file_history_session)").all(),
    ).toMatchObject([{ name: "session_id" }, { name: "created_at" }]);
  });

  it("counts replies from before the upgrade as seen, not turns still running", async () => {
    const dbPath = await tempDbPath();
    initDatabase({
      dbPath,
      migrations: INITIAL_MIGRATIONS.filter(({ version }) => version < "042"),
    });
    getDatabase().exec(`
      INSERT INTO session(id,project_id,working_directory,created_at,updated_at)
      VALUES ('replied','p','/tmp',1,1), ('running','p','/tmp',1,1), ('empty','p','/tmp',1,1);
      INSERT INTO run_ledger(run_id,session_id,trigger,status,created_at,ended_at,context_scope_id)
      VALUES ('r1','replied','user','succeeded',1,1000,NULL),
             ('r2','replied','user','failed',1,2000,NULL),
             ('r3','replied','user','interrupted',1,3000,NULL),
             ('r4','replied','user','succeeded',1,4000,'subagent'),
             ('r5','running','user','running',1,NULL,NULL);
    `);
    closeDatabase();
    initDatabase({ dbPath });
    expect(
      getDatabase()
        .prepare("SELECT id, seen_turn_ended_at FROM session ORDER BY id")
        .all(),
    ).toEqual([
      { id: "empty", seen_turn_ended_at: null },
      { id: "replied", seen_turn_ended_at: 2_000 },
      { id: "running", seen_turn_ended_at: null },
    ]);
    const unread = (): readonly string[] =>
      listGlobalSessions()
        .sessions.filter((session) => session.unread)
        .map((session) => session.id);
    expect(unread()).toEqual([]);
    getDatabase().exec(
      "UPDATE run_ledger SET status = 'succeeded', ended_at = 5000 WHERE run_id = 'r5'",
    );
    expect(unread()).toEqual(["running"]);
  });

  it("upgrades a real 014 prompt submission fixture with idempotency and lease columns", async () => {
    const dbPath = await tempDbPath();
    const through014 = INITIAL_MIGRATIONS.filter(
      (migration) => migration.version <= "014_prompt_submission",
    );
    initDatabase({ dbPath, migrations: through014 });
    const db = getDatabase();
    db.prepare(
      `INSERT INTO session
        (id, project_id, project_root, title, status, created_at, updated_at, data)
       VALUES ('session_legacy', 'project', '/repo', 'Legacy', 'active', 1, 1, '{}')`,
    ).run();
    db.prepare(
      `INSERT INTO prompt_submission
        (prompt_id, scope_key, session_id, user_message_id, text, status,
         created_at, updated_at)
       VALUES ('prompt_legacy', '/repo', 'session_legacy', 'message_legacy',
               'legacy text', 'queued', 2, 2)`,
    ).run();

    closeDatabase();
    initDatabase({ dbPath });

    expect(
      getDatabase()
        .prepare<{
          client_request_id: string;
          edit_lease_expires_at: number | null;
          edit_lease_id: string | null;
          edit_lease_owner_id: string | null;
        }>(
          `SELECT client_request_id, edit_lease_id, edit_lease_owner_id,
                  edit_lease_expires_at
           FROM prompt_submission WHERE prompt_id = 'prompt_legacy'`,
        )
        .get(),
    ).toEqual({
      client_request_id: "legacy:prompt_legacy",
      edit_lease_expires_at: null,
      edit_lease_id: null,
      edit_lease_owner_id: null,
    });

    const legacyInsert = getDatabase().prepare(
      `INSERT INTO prompt_submission
        (prompt_id, scope_key, session_id, user_message_id, text, status,
         created_at, updated_at, accepted_at, admission_order)
       VALUES (?, '/repo', 'session_legacy', ?, ?, 'queued', ?, ?, 4, 4)`,
    );
    expect(() => {
      legacyInsert.run(
        "prompt_rollback_1",
        "message_rollback_1",
        "rollback one",
        3,
        3,
      );
      legacyInsert.run(
        "prompt_rollback_2",
        "message_rollback_2",
        "rollback two",
        4,
        4,
      );
    }).not.toThrow();
  });

  it("creates physical message context-scope columns and indexes", async () => {
    const dbPath = await tempDbPath();

    initDatabase({ dbPath });

    const messageColumns = getDatabase()
      .prepare<{ name: string }>("PRAGMA table_info(message)")
      .all()
      .map((row) => row.name);
    expect(messageColumns).toEqual(
      expect.arrayContaining(["context_scope_id"]),
    );

    const indexes = getDatabase()
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index'",
      )
      .all()
      .map((row) => row.name);
    expect(indexes).toContain("idx_message_session_scope_time");
  });

  it("creates physical subagent owner columns and indexes", async () => {
    const dbPath = await tempDbPath();

    initDatabase({ dbPath });

    const subagentColumns = getDatabase()
      .prepare<{ name: string }>("PRAGMA table_info(subagent_instance)")
      .all()
      .map((row) => row.name);
    expect(subagentColumns).toEqual(
      expect.arrayContaining(["owner_id", "owner_pid"]),
    );

    const indexes = getDatabase()
      .prepare<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index'",
      )
      .all()
      .map((row) => row.name);
    expect(indexes).toContain("idx_subagent_instance_owner_status");
  });

  it("creates subagent_instance with per-session context-scope uniqueness", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    const db = getDatabase();
    expect(
      db
        .prepare<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(schema.subagentInstance.tableName),
    ).toEqual({ name: schema.subagentInstance.tableName });

    db.prepare(
      `INSERT INTO ${schema.session.tableName}
        (id, project_id, working_directory, agent, parent_id, title, status, created_at, updated_at, message_count, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "child_1",
      "project_1",
      "/tmp/project",
      "explore",
      "parent_1",
      "child",
      "active",
      1,
      1,
      0,
      "{}",
    );
    const insert = db.prepare(
      `INSERT INTO ${schema.subagentInstance.tableName}
        (subagent_id, session_id, context_scope_id, parent_session_id, role, initial_prompt, status, pending_queue, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    insert.run(
      "subagent_a",
      "child_1",
      "subagent_a",
      "parent_1",
      "explore",
      "first",
      "idle",
      "[]",
      1,
      1,
    );
    expect(() =>
      insert.run(
        "subagent_b",
        "child_1",
        "subagent_b",
        "parent_1",
        "research",
        "second",
        "idle",
        "[]",
        2,
        2,
      ),
    ).not.toThrow();
    expect(() =>
      insert.run(
        "subagent_c",
        "child_1",
        "subagent_a",
        "parent_1",
        "generic",
        "duplicate scope",
        "idle",
        "[]",
        3,
        3,
      ),
    ).toThrow(/UNIQUE/i);
  });

  it("drops legacy scheduler_job tables when upgrading an existing database", async () => {
    const dbPath = await tempDbPath();
    const legacyMigrations: MigrationDefinition[] = [
      {
        version: "001_initial",
        sql: `${INITIAL_MIGRATIONS[0]?.sql ?? ""} CREATE TABLE scheduler_job (id TEXT PRIMARY KEY);`,
      },
      {
        version: "002_part_order_unique",
        sql: "SELECT 1;",
      },
      {
        version: "003_app_state",
        sql: "SELECT 1;",
      },
    ];

    initDatabase({ dbPath, migrations: legacyMigrations });
    expect(
      getDatabase()
        .prepare<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("scheduler_job"),
    ).toEqual({ name: "scheduler_job" });

    closeDatabase();
    initDatabase({ dbPath });

    const db = getDatabase();
    expect(
      db
        .prepare<{
          name: string;
        }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("scheduler_job"),
    ).toBeUndefined();
    expect(
      db
        .prepare<{
          version: string;
        }>(
          `SELECT version FROM ${schema.migration.tableName} WHERE version = ?`,
        )
        .get("004_drop_scheduler_job"),
    ).toEqual({ version: "004_drop_scheduler_job" });
    expect(
      db
        .prepare<{
          version: string;
        }>(
          `SELECT version FROM ${schema.migration.tableName} WHERE version = ?`,
        )
        .get("005_snapshot_git_sidecar"),
    ).toEqual({ version: "005_snapshot_git_sidecar" });
  });

  it("adds run owner columns and removes the legacy backend lease when upgrading", async () => {
    const dbPath = await tempDbPath();
    const legacyMigrations: MigrationDefinition[] = [
      {
        version: "001_initial",
        sql: INITIAL_MIGRATIONS[0]?.sql ?? "",
      },
      { version: "002_part_order_unique", sql: "SELECT 1;" },
      {
        version: "003_app_state",
        sql: `
          CREATE TABLE app_state (
            scope TEXT NOT NULL,
            key TEXT NOT NULL,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (scope, key)
          );
        `,
      },
      { version: "004_drop_scheduler_job", sql: "SELECT 1;" },
      { version: "005_snapshot_git_sidecar", sql: "SELECT 1;" },
    ];

    initDatabase({ dbPath, migrations: legacyMigrations });
    getDatabase()
      .prepare(
        `INSERT INTO ${schema.appState.tableName} (scope, key, value, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        "global",
        "persistentUiBackendLease",
        JSON.stringify({ ownerId: "old", pid: 123, updatedAt: 1 }),
        1,
      );

    closeDatabase();
    initDatabase({ dbPath });

    const columns = getDatabase()
      .prepare<{ name: string }>("PRAGMA table_info(run_ledger)")
      .all()
      .map((row) => row.name);
    expect(columns).toEqual(expect.arrayContaining(["owner_id", "owner_pid"]));
    expect(
      getDatabase()
        .prepare<{ value: string }>(
          `SELECT value FROM ${schema.appState.tableName}
           WHERE scope = ? AND key = ?`,
        )
        .get("global", "persistentUiBackendLease"),
    ).toBeUndefined();
  });

  it("skips a migration another process applied after this one looked", async () => {
    const dbPath = await tempDbPath();
    const migrations: MigrationDefinition[] = [
      { version: "001_base", sql: "CREATE TABLE item (id TEXT PRIMARY KEY);" },
      { version: "002_column", sql: "ALTER TABLE item ADD COLUMN note TEXT;" },
    ];
    initDatabase({ dbPath, migrations: migrations.slice(0, 1) });
    closeDatabase();

    // The clock is read after the first look and before the write lock.
    const now = vi.fn(() => {
      const other = new NodeSqliteConnection(dbPath);
      other.exec(migrations[1].sql);
      other.exec("INSERT INTO migration VALUES ('002_column', 7)");
      other.close();
      return 9;
    });
    initDatabase({ dbPath, migrations, now });
    expect(now).toHaveBeenCalledTimes(1);
    expect(
      getDatabase()
        .prepare("SELECT applied_at FROM migration WHERE version = ?")
        .get("002_column"),
    ).toEqual({ applied_at: 7 });
    // The transaction is closed: an ordinary write still works.
    await withTransaction((tx) => {
      tx.exec("INSERT INTO item VALUES ('a', 'b')");
    });
  });

  it("rolls back a failed migration and exposes the failed version", async () => {
    const dbPath = await tempDbPath();
    const migrations: MigrationDefinition[] = [
      {
        version: "001_ok",
        sql: "CREATE TABLE ok_table (id TEXT PRIMARY KEY);",
      },
      {
        version: "002_bad",
        sql: "CREATE TABLE bad_table (id TEXT PRIMARY KEY); INSERT INTO missing_table VALUES ('x');",
      },
    ];

    expect(() => {
      initDatabase({ dbPath, migrations });
    }).toThrow(MigrationError);

    closeDatabase();
    initDatabase({ dbPath, migrations: migrations.slice(0, 1) });
    const db = getDatabase();
    expect(
      db
        .prepare<{
          version: string;
        }>(`SELECT version FROM ${schema.migration.tableName}`)
        .all(),
    ).toEqual([{ version: "001_ok" }]);
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bad_table'",
        )
        .get(),
    ).toBeUndefined();
  });

  it("enforces foreign keys at the database layer", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    expect(() => {
      getDatabase()
        .prepare(
          `INSERT INTO ${schema.message.tableName}
            (id, session_id, role, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run("msg_1", "missing_session", "user", 1, 1, "{}");
    }).toThrow(/FOREIGN KEY/i);
  });

  it("rolls back all writes when a transaction fails", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    await expect(
      withTransaction((db) => {
        db.prepare(
          `INSERT INTO ${schema.session.tableName}
            (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          "session_1",
          "project_1",
          "/tmp/project",
          "default",
          "hello",
          "active",
          1,
          1,
          0,
          "{}",
        );
        db.prepare(
          `INSERT INTO ${schema.message.tableName}
            (id, session_id, role, created_at, updated_at, data)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run("msg_1", "missing_session", "user", 1, 1, "{}");
      }),
    ).rejects.toThrow(/FOREIGN KEY/i);

    expect(
      getDatabase()
        .prepare<{
          count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get(),
    ).toEqual({ count: 0 });
  });

  it("commits all writes when a transaction succeeds", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    await withTransaction((db) => {
      db.prepare(
        `INSERT INTO ${schema.session.tableName}
          (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "session_1",
        "project_1",
        "/tmp/project",
        "default",
        "hello",
        "active",
        1,
        1,
        0,
        "{}",
      );
    });

    expect(
      getDatabase()
        .prepare<{
          count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get(),
    ).toEqual({ count: 1 });
  });

  it("rejects async transaction callbacks without executing delayed writes", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    const asyncOperation = async (db: DatabaseConnection): Promise<void> => {
      await Promise.resolve();
      db.prepare(
        `INSERT INTO ${schema.session.tableName}
          (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "session_1",
        "project_1",
        "/tmp/project",
        "default",
        "hello",
        "active",
        1,
        1,
        0,
        "{}",
      );
    };

    await expect(
      withTransaction(
        asyncOperation as unknown as (db: DatabaseConnection) => void,
      ),
    ).rejects.toThrow(/synchronous/);
    await Promise.resolve();

    expect(
      getDatabase()
        .prepare<{
          count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get(),
    ).toEqual({ count: 0 });
  });

  it("invalidates the transaction connection when a thenable escapes", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });
    let escaped: Promise<void> | undefined;
    const escapingOperation = ((db: DatabaseConnection) => {
      escaped = Promise.resolve().then(() => {
        db.prepare(
          `INSERT INTO ${schema.session.tableName}
            (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          "session_1",
          "project_1",
          "/tmp/project",
          "default",
          "hello",
          "active",
          1,
          1,
          0,
          "{}",
        );
      });
      return escaped;
    }) as unknown as SyncTransactionCallback<void>;

    await expect(withTransaction(escapingOperation)).rejects.toThrow(
      /synchronous/,
    );

    await expect(escaped).rejects.toThrow(/transaction is no longer active/);
    expect(
      getDatabase()
        .prepare<{
          count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get(),
    ).toEqual({ count: 0 });
  });

  it("rolls back writes performed before a thenable escapes", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });
    const thenableOperation = ((db: DatabaseConnection) => {
      db.prepare(
        `INSERT INTO ${schema.session.tableName}
          (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "session_1",
        "project_1",
        "/tmp/project",
        "default",
        "hello",
        "active",
        1,
        1,
        0,
        "{}",
      );
      return Promise.resolve();
    }) as unknown as SyncTransactionCallback<void>;

    await expect(withTransaction(thenableOperation)).rejects.toThrow(
      /synchronous/,
    );

    expect(
      getDatabase()
        .prepare<{
          count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get(),
    ).toEqual({ count: 0 });
  });

  it("prevents parts from referencing a message in a different session", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });
    const db = getDatabase();
    const insertSession = db.prepare(
      `INSERT INTO ${schema.session.tableName}
        (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertSession.run(
      "session_a",
      "project_1",
      "/tmp/project",
      "default",
      "A",
      "active",
      1,
      1,
      0,
      "{}",
    );
    insertSession.run(
      "session_b",
      "project_1",
      "/tmp/project",
      "default",
      "B",
      "active",
      1,
      1,
      0,
      "{}",
    );
    db.prepare(
      `INSERT INTO ${schema.message.tableName}
        (id, session_id, role, created_at, updated_at, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("msg_a", "session_a", "user", 1, 1, "{}");

    expect(() => {
      db.prepare(
        `INSERT INTO ${schema.part.tableName}
          (id, message_id, session_id, type, order_index, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("part_1", "msg_a", "session_b", "text", 0, 1, 1, "{}");
    }).toThrow(/FOREIGN KEY/i);
  });

  it("prevents run ledger records from referencing a missing session", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });

    expect(() => {
      getDatabase()
        .prepare(
          `INSERT INTO ${schema.runLedger.tableName}
            (run_id, session_id, trigger, status, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run("run_1", "missing_session", "user", "pending", 1);
    }).toThrow(/FOREIGN KEY/i);
  });

  it("prevents snapshot checkpoints from referencing a run in a different session", async () => {
    const dbPath = await tempDbPath();
    initDatabase({ dbPath });
    const db = getDatabase();
    const insertSession = db.prepare(
      `INSERT INTO ${schema.session.tableName}
        (id, project_id, working_directory, agent, title, status, created_at, updated_at, message_count, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertSession.run(
      "session_a",
      "project_1",
      "/tmp/project",
      "default",
      "A",
      "active",
      1,
      1,
      0,
      "{}",
    );
    insertSession.run(
      "session_b",
      "project_1",
      "/tmp/project",
      "default",
      "B",
      "active",
      1,
      1,
      0,
      "{}",
    );
    db.prepare(
      `INSERT INTO ${schema.runLedger.tableName}
        (run_id, session_id, trigger, status, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("run_b", "session_b", "user", "pending", 1);

    expect(() => {
      db.prepare(
        `INSERT INTO ${schema.snapshotCheckpoint.tableName}
          (checkpoint_id, session_id, run_id, turn_id, workdir, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("checkpoint_1", "session_a", "run_b", "turn_1", "/tmp/project", 1);
    }).toThrow(/FOREIGN KEY/i);
  });

  it("retries SQLITE_BUSY failures and throws DatabaseBusyError after exhaustion", () => {
    let attempts = 0;
    const result = runWithBusyRetry(
      () => {
        attempts += 1;
        if (attempts < 3) {
          const error = new Error("database is locked") as Error & {
            code: string;
          };
          error.code = "SQLITE_BUSY";
          throw error;
        }
        return "ok";
      },
      { maxRetries: 3, baseDelayMs: 0, jitterMs: 0, sleep: () => undefined },
    );

    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(() =>
      runWithBusyRetry(
        () => {
          const error = new Error("database is locked") as Error & {
            code: string;
          };
          error.code = "ERR_SQLITE_ERROR";
          throw error;
        },
        { maxRetries: 1, baseDelayMs: 0, jitterMs: 0, sleep: () => undefined },
      ),
    ).toThrow(DatabaseBusyError);
  });

  it("uses the OHBABY_DB_PATH environment override", async () => {
    const dbPath = await tempDbPath();
    const previous = process.env.OHBABY_DB_PATH;
    process.env.OHBABY_DB_PATH = dbPath;
    try {
      initDatabase();
      expect(getDatabase().path).toBe(dbPath);
    } finally {
      if (previous === undefined) {
        delete process.env.OHBABY_DB_PATH;
      } else {
        process.env.OHBABY_DB_PATH = previous;
      }
    }
  });
});

it("upgrades existing request owners once and cascades the lookup index with messages", async () => {
  const dbPath = await tempDbPath();
  initDatabase({
    dbPath,
    migrations: INITIAL_MIGRATIONS.filter((m) => m.version < "020"),
  });
  const db = getDatabase();
  db.prepare(
    "INSERT INTO session(id,project_id,project_root,agent,title,status,created_at,updated_at,message_count,data) VALUES('lookup-session','project','/repo','default','test','active',1,1,1,'{}')",
  ).run();
  db.prepare(
    "INSERT INTO message(id,session_id,role,created_at,updated_at,data) VALUES('lookup-message','lookup-session','assistant',1,1,?)",
  ).run(
    JSON.stringify({
      id: "lookup-message",
      modelRequests: [{ requestId: "existing-request" }],
    }),
  );
  closeDatabase();
  initDatabase({ dbPath });
  const reopened = getDatabase();
  expect(
    reopened
      .prepare(
        "SELECT message_id FROM current_run_request_owner WHERE request_id=?",
      )
      .get("existing-request"),
  ).toEqual({ message_id: "lookup-message" });
  reopened.prepare("DELETE FROM message WHERE id='lookup-message'").run();
  expect(
    reopened.prepare("SELECT * FROM current_run_request_owner").all(),
  ).toEqual([]);
});
