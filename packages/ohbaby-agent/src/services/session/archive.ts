import { DatabaseReminderEmptySampleStore } from "../reminder/empty-sample-store.js";
import { randomUUID } from "node:crypto";
import { DatabaseShellJobStore } from "../../shell-jobs/store.js";
import { ShellJobRecovery } from "../../shell-jobs/recovery.js";
import { readProcessIdentity } from "../../shell/process-identity.js";
import {
  getDatabase,
  runWriteTransaction,
  SHELL_JOB_UNSETTLED_SQL,
  type DatabaseConnection,
} from "../database/index.js";
import { SessionRunBusyError } from "../../runtime/run-ledger/errors.js";
import { SessionArchiveError, SideChatUnsupportedError } from "./errors.js";
import { processOwnerId } from "../../utils/process-owner.js";
import { readActiveMainSession, readSessionRow } from "./database-store.js";
import type { Session } from "./types.js";

export { SessionArchiveError, type SessionArchiveErrorCode } from "./errors.js";
export interface RestoreArchivedSessionInput {
  readonly workspaceAvailable: boolean;
  readonly nextDirectoryExists: boolean;
  readonly defaultDirectory: string;
  readonly now: number;
}
export interface DeletedSessionData {
  readonly sessionIds: readonly string[];
  readonly checkpoints: readonly {
    readonly checkpointId: string;
    readonly workdir: string;
  }[];
}
export function assertSessionRoot(
  session: Session | null | undefined,
  sessionId: string,
): Session {
  if (!session) throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
  if (session.parentId !== undefined || session.isSubagent || session.sideChat)
    throw new SessionArchiveError("SESSION_NOT_ROOT", sessionId);
  return session;
}
export function assertArchivedRoot(
  row: Session | null | undefined,
  sessionId: string,
): Session {
  const session = assertSessionRoot(row, sessionId);
  if (session.status !== "archived")
    throw new SessionArchiveError("SESSION_NOT_ARCHIVED", sessionId);
  return session;
}

/** Filesystem checks happen before this synchronous transaction callback. */
export function restoreArchivedSession(
  sessionId: string,
  input: RestoreArchivedSessionInput,
  db: DatabaseConnection = getDatabase(),
): Promise<Session> {
  return runWriteTransaction(db, () => {
    const session = assertArchivedRoot(
      readSessionRow(db, sessionId),
      sessionId,
    );
    const workspace = input.workspaceAvailable
      ? session.workspaceDirectory
      : undefined;
    const pending =
      input.nextDirectoryExists || session.remoteWorkspace
        ? session.pendingWorkingDirectory
        : (workspace ?? input.defaultDirectory);
    db.prepare(
      `UPDATE session SET workspace_directory = ?,
       additional_workspace_directories = CASE WHEN ? IS NULL THEN NULL ELSE additional_workspace_directories END,
       pending_working_directory = ?, status = 'active', updated_at = ? WHERE id = ?`,
    ).run(
      workspace ?? null,
      workspace ?? null,
      pending ?? null,
      input.now,
      sessionId,
    );
    const restored = readSessionRow(db, sessionId);
    if (!restored)
      throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
    return restored;
  });
}

// UNION terminates even if corrupted parent links contain cycles; no bound ID array.
const SESSION_TREE = `WITH RECURSIVE tree(id) AS (
  SELECT id FROM session WHERE id = ?
  UNION SELECT s.id FROM session s JOIN tree ON s.parent_id = tree.id
)`;

/** Preflight the entire archived tree before attempting any recovery signals. */
export async function recoverArchivedSessionShellJobs(
  sessionId: string,
  db: DatabaseConnection = getDatabase(),
): Promise<void> {
  assertArchivedRoot(readSessionRow(db, sessionId), sessionId);
  const store = new DatabaseShellJobStore({ db });
  const identity = await readProcessIdentity(process.pid);
  const recovery = new ShellJobRecovery({
    store,
    backend: {
      ownerId: `archive-${randomUUID()}`,
      pid: process.pid,
      startToken: identity.state === "present" ? identity.startToken : null,
    },
  });
  const rows = store.listUnsettled(sessionId);
  for (const row of rows) await recovery.assertCanManage(row.jobId);
  for (const row of rows) await recovery.recover(row.jobId);
  if (store.listUnsettled(sessionId).length)
    throw Object.assign(new Error("Shell resource cleanup is unconfirmed"), {
      code: "SHELL_JOB_CLEANUP_UNCONFIRMED",
    });
  assertTreeIdle(db, sessionId);
}

/** Side chats reference the main session in JSON, outside the parent_id tree. */
export function prepareActiveDelete(
  sessionId: string,
  db: DatabaseConnection = getDatabase(),
): string[] {
  readActiveMainSession(db, sessionId);
  const sides = db
    .prepare<{ id: string; owner: string }>(
      `SELECT id, json_extract(data, '$.sideChat.ownerId') AS owner FROM session
     WHERE json_extract(data, '$.sideChat.mainSessionId') = ? ORDER BY id`,
    )
    .all(sessionId);
  if (sides.some((side) => side.owner !== processOwnerId))
    throw new SessionRunBusyError(sessionId, []);
  const roots = [sessionId, ...sides.map((side) => side.id)];
  for (const id of roots) {
    const busy = db
      .prepare(
        `${SESSION_TREE} SELECT 1 FROM subagent_execution
       WHERE root_session_id IN (SELECT id FROM tree) AND rewound_at IS NULL AND status IN ('queued','running')
       UNION ALL SELECT 1 FROM shell_job WHERE session_id IN (SELECT id FROM tree)
       AND ${SHELL_JOB_UNSETTLED_SQL} LIMIT 1`,
      )
      .get(id);
    if (busy) throw new SessionRunBusyError(sessionId, []);
    assertNoPendingRunsOrPrompts(db, id);
  }
  return roots;
}

/** Recheck after terminal shutdown. Never delete a newly opened side chat. */
export function deleteActiveSession(
  sessionId: string,
  expectedRoots: readonly string[],
  db: DatabaseConnection = getDatabase(),
): Promise<DeletedSessionData> {
  return runWriteTransaction(db, (tx) => {
    const roots = prepareActiveDelete(sessionId, tx);
    if (
      roots.length !== expectedRoots.length ||
      roots.some((id, i) => id !== expectedRoots[i])
    )
      throw new SessionRunBusyError(sessionId, []);
    const trees = roots.reverse().map((id) => deleteTree(tx, id));
    return {
      sessionIds: trees.flatMap((tree) => tree.sessionIds),
      checkpoints: trees.flatMap((tree) => tree.checkpoints),
    };
  });
}

/** Checks and all relational deletes share one write transaction. */
export function deleteArchivedSession(
  sessionId: string,
  db: DatabaseConnection = getDatabase(),
): Promise<DeletedSessionData> {
  return runWriteTransaction(db, () => {
    assertArchivedRoot(readSessionRow(db, sessionId), sessionId);
    assertTreeIdle(db, sessionId);
    return deleteTree(db, sessionId);
  });
}

/** Recheck after asynchronous side-chat shutdown, while no other process can admit work. */
export function archiveIdleRoot(
  db: DatabaseConnection,
  sessionId: string,
  now: number,
): Promise<Session> {
  return runWriteTransaction(db, (tx) => {
    const session = readSessionRow(tx, sessionId);
    if (!session) throw new SessionArchiveError("SESSION_NOT_FOUND", sessionId);
    if (session.sideChat) throw new SideChatUnsupportedError();
    if (session.isSubagent || session.parentId !== undefined)
      throw new SessionArchiveError("SESSION_NOT_ROOT", sessionId);
    if (
      tx
        .prepare(
          "SELECT 1 FROM session WHERE json_extract(data, '$.sideChat.mainSessionId') = ? LIMIT 1",
        )
        .get(sessionId)
    )
      throw new SessionRunBusyError(sessionId, []);
    assertTreeIdle(tx, sessionId);
    tx.prepare(
      "UPDATE session SET status = 'archived', updated_at = ? WHERE id = ?",
    ).run(now, sessionId);
    return { ...session, status: "archived", updatedAt: now };
  });
}

export function deleteSideChatSession(
  db: DatabaseConnection,
  sessionId: string,
  options: { readonly skipBusyCheck?: boolean } = {},
): Promise<DeletedSessionData> {
  return runWriteTransaction(db, (tx) => {
    const session = readSessionRow(tx, sessionId);
    if (!session) return { sessionIds: [], checkpoints: [] };
    if (!session.sideChat)
      throw new SideChatUnsupportedError("Only a side chat can be closed");
    if (!options.skipBusyCheck) assertTreeIdle(tx, sessionId);
    else assertShellTreeSettled(tx, sessionId);
    return deleteTree(tx, sessionId);
  });
}

function assertShellTreeSettled(
  db: DatabaseConnection,
  sessionId: string,
): void {
  const columns = db
    .prepare<{ name: string }>("PRAGMA table_info(shell_job)")
    .all();
  if (!columns.some((column) => column.name === "tracking_released_at")) return;
  const pending = db
    .prepare(
      `${SESSION_TREE} SELECT 1 FROM shell_job WHERE session_id IN (SELECT id FROM tree) AND ${SHELL_JOB_UNSETTLED_SQL} LIMIT 1`,
    )
    .get(sessionId);
  if (pending)
    throw Object.assign(new Error("Shell resource cleanup is unconfirmed"), {
      code: "SHELL_JOB_CLEANUP_UNCONFIRMED",
    });
}

function assertTreeIdle(db: DatabaseConnection, sessionId: string): void {
  assertShellTreeSettled(db, sessionId);
  assertNoPendingRunsOrPrompts(db, sessionId);
}

function assertNoPendingRunsOrPrompts(
  db: DatabaseConnection,
  sessionId: string,
): void {
  // Older versions allowed archiving busy sessions. Do not destroy their work.
  const activeRuns = db
    .prepare<{
      run_id: string;
    }>(
      `${SESSION_TREE} SELECT run_id FROM run_ledger WHERE session_id IN (SELECT id FROM tree) AND status IN ('pending', 'running')`,
    )
    .all(sessionId);
  const pendingPrompt = db
    .prepare(
      `${SESSION_TREE} SELECT 1 FROM prompt_submission WHERE session_id IN (SELECT id FROM tree) AND status IN ('queued', 'starting', 'running') LIMIT 1`,
    )
    .get(sessionId);
  if (activeRuns.length > 0 || pendingPrompt)
    throw new SessionRunBusyError(
      sessionId,
      activeRuns.map((run) => run.run_id),
    );
}

function deleteTree(
  db: DatabaseConnection,
  sessionId: string,
): DeletedSessionData {
  const sessionIds = db
    .prepare<{ id: string }>(`${SESSION_TREE} SELECT id FROM tree`)
    .all(sessionId)
    .map((row) => row.id);
  new DatabaseReminderEmptySampleStore(db).deleteBySessions(sessionIds);
  const checkpoints = db
    .prepare<{
      checkpointId: string;
      workdir: string;
    }>(
      `${SESSION_TREE} SELECT checkpoint_id AS checkpointId, workdir FROM snapshot_checkpoint WHERE session_id IN (SELECT id FROM tree)`,
    )
    .all(sessionId);
  db.prepare(
    `${SESSION_TREE} DELETE FROM app_state WHERE scope='goal-driver' AND key IN (SELECT id FROM tree)`,
  ).run(sessionId);
  db.prepare(
    `${SESSION_TREE} DELETE FROM goal_record WHERE session_id IN (SELECT id FROM tree)`,
  ).run(sessionId);
  db.prepare(
    `${SESSION_TREE} DELETE FROM subagent_execution WHERE parent_session_id IN (SELECT id FROM tree) OR root_session_id IN (SELECT id FROM tree) OR child_session_id IN (SELECT id FROM tree)`,
  ).run(sessionId);
  db.prepare(
    `${SESSION_TREE} DELETE FROM subagent_instance WHERE parent_session_id IN (SELECT id FROM tree)`,
  ).run(sessionId);
  db.prepare(
    `${SESSION_TREE} DELETE FROM session WHERE id IN (SELECT id FROM tree)`,
  ).run(sessionId);
  return { sessionIds, checkpoints };
}
