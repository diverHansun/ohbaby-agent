import { randomUUID } from "node:crypto";
import { effectiveSessionSettings, isUserFacingSession } from "./types.js";
import {
  checkSessionPatch,
  invalidBinding,
  listedBinding,
  validateBinding,
} from "./remote-binding.js";
import {
  getDatabase,
  runWriteTransaction,
  schema,
  type DatabaseConnection,
} from "../database/index.js";
import {
  DuplicateSessionError,
  InvalidSessionLimitError,
  SessionArchiveError,
  SideChatUnsupportedError,
  SessionNotFoundError,
} from "./errors.js";
import {
  isSessionInWorkingDirectory,
  normalizeSessionDirectory,
  withSessionWorkingDirectory,
} from "./working-directory.js";
import type {
  ListSessionOptions,
  Session,
  SessionWorkingDirectoryInput,
  SessionSettings,
  SessionStore,
} from "./types.js";

export interface SessionRow {
  readonly id: string;
  readonly project_id: string;
  readonly working_directory: string;
  readonly workspace_directory: string | null;
  readonly remote_workspace: string | null;
  readonly additional_workspace_directories: string | null;
  readonly pending_working_directory: string | null;
  readonly agent: string | null;
  readonly parent_id: string | null;
  readonly title: string | null;
  readonly status: Session["status"];
  readonly created_at: number;
  readonly updated_at: number;
  readonly message_count: number;
  readonly last_message_at: number | null;
  readonly data: string;
}

export interface SessionData extends SessionSettings {
  readonly workspaceGrantIds?: Session["workspaceGrantIds"];
  readonly fork?: Session["fork"];
  readonly sideChat?: Session["sideChat"];
  readonly reasoning?: Session["reasoning"];
  readonly modelEntryId?: string;
  readonly childrenIds?: readonly string[];
  readonly isSubagent?: boolean;
}

interface WorkingDirectoryRow {
  readonly working_directory: string;
  readonly latest_updated_at: number;
}

export function listKnownSessionWorkingDirectories(
  database: DatabaseConnection = getDatabase(),
): readonly string[] {
  const rows = database
    .prepare<WorkingDirectoryRow>(
      `SELECT working_directory, MAX(updated_at) AS latest_updated_at FROM (
         SELECT working_directory, updated_at FROM ${schema.session.tableName}
         UNION ALL
         SELECT pending_working_directory AS working_directory, updated_at
         FROM ${schema.session.tableName} WHERE pending_working_directory IS NOT NULL
       )
       WHERE working_directory <> ''
       GROUP BY working_directory
       ORDER BY latest_updated_at DESC, working_directory ASC`,
    )
    .all();
  const workingDirectories = new Map<string, string>();
  for (const row of rows) {
    const normalized = normalizeSessionDirectory(row.working_directory);
    if (!workingDirectories.has(normalized)) {
      workingDirectories.set(normalized, row.working_directory);
    }
  }
  return [...workingDirectories.values()];
}

function encodeAdditionalWorkspaces(
  binding: SessionWorkspaceBinding,
): string | null {
  return binding.workspaceDirectory &&
    binding.additionalWorkspaceDirectories?.length
    ? JSON.stringify(binding.additionalWorkspaceDirectories)
    : null;
}

function encodeRemoteWorkspace(session: Session): string | null {
  return session.remoteWorkspace
    ? JSON.stringify(validateBinding(session.remoteWorkspace))
    : null;
}

export interface SessionWorkspaceBinding {
  /** Sidebar workspace; undefined removes the session from every workspace. */
  readonly workspaceDirectory?: string;
  readonly additionalWorkspaceDirectories?: readonly string[];
  /** Next-turn execution directory; undefined cancels a pending change. */
  readonly pendingWorkingDirectory?: string;
}

/**
 * Writes the workspace binding directly. Run inside the caller's transaction
 * when queued prompts move with it; the execution directory never changes here.
 */
export function writeSessionWorkspaceBinding(
  db: DatabaseConnection,
  sessionId: string,
  binding: SessionWorkspaceBinding,
  updatedAt: number,
): Session {
  const previous = readSessionRow(db, sessionId);
  if (!previous) throw new SessionNotFoundError(sessionId);
  if (previous.remoteWorkspace) invalidBinding();
  // Both queue adoption and direct moves commit these IDs with the selection.
  // An older session's existing bindings keep their initial identity.
  const directories = (value: SessionWorkspaceBinding): string[] =>
    value.workspaceDirectory
      ? [
          value.workspaceDirectory,
          ...(value.additionalWorkspaceDirectories ?? []),
        ].map((path) => normalizeSessionDirectory(path))
      : [];
  const retained = new Set(directories(previous));
  const workspaceGrantIds = Object.fromEntries(
    directories(binding).map((path) => [
      path,
      retained.has(path)
        ? (previous.workspaceGrantIds?.[path] ?? "initial")
        : randomUUID(),
    ]),
  );
  // When the execution workspace changes, its next backend recovers the goal on entry.
  db.prepare(
    `DELETE FROM app_state WHERE scope='goal-driver' AND key=? AND EXISTS (
    SELECT 1 FROM session WHERE id=? AND COALESCE(pending_working_directory, working_directory)
      <> COALESCE(?, working_directory))`,
  ).run(sessionId, sessionId, binding.pendingWorkingDirectory ?? null);
  const result = db
    .prepare(
      `UPDATE ${schema.session.tableName}
       SET workspace_directory = ?, additional_workspace_directories = ?, pending_working_directory = ?, updated_at = ?,
           data = json_set(data, '$.workspaceGrantIds', json(?))
       WHERE id = ?`,
    )
    .run(
      binding.workspaceDirectory ?? null,
      encodeAdditionalWorkspaces(binding),
      binding.pendingWorkingDirectory ?? null,
      updatedAt,
      JSON.stringify(workspaceGrantIds),
      sessionId,
    );
  if (result.changes !== 1) {
    throw new SessionNotFoundError(sessionId);
  }
  const row = db
    .prepare<SessionRow>(
      `SELECT * FROM ${schema.session.tableName} WHERE id = ?`,
    )
    .get(sessionId);
  if (!row) {
    throw new SessionNotFoundError(sessionId);
  }
  return rowToSession(row);
}

/**
 * The default directory is never a workspace. Migration 025 cannot know its
 * path, so sessions that ran there before the upgrade are fixed at startup.
 * Safe to repeat: new sessions never get this binding.
 */
export function clearDefaultDirectoryWorkspaceBindings(
  db: DatabaseConnection,
  defaultDirectories: readonly string[],
): number {
  let changed = 0;
  for (const directory of new Set(defaultDirectories)) {
    changed += db
      .prepare(
        `UPDATE ${schema.session.tableName}
         SET workspace_directory = NULL, additional_workspace_directories = NULL WHERE workspace_directory = ?`,
      )
      .run(directory).changes;
  }
  return changed;
}

export function readSessionRow(
  db: DatabaseConnection,
  sessionId: string,
): Session | null {
  const row = db
    .prepare<SessionRow>(
      `SELECT * FROM ${schema.session.tableName} WHERE id = ?`,
    )
    .get(sessionId);
  return row ? rowToSession(row) : null;
}

/** History can only be copied from an active, ordinary root session. */
export function readActiveMainSession(
  db: DatabaseConnection,
  id: string,
): Session {
  const session = readSessionRow(db, id);
  if (!session) throw new SessionArchiveError("SESSION_NOT_FOUND", id);
  if (session.parentId !== undefined || session.isSubagent)
    throw new SessionArchiveError("SESSION_NOT_ROOT", id);
  if (session.status !== "active")
    throw new SessionArchiveError("SESSION_ARCHIVED", id);
  if (session.sideChat) throw new SideChatUnsupportedError();
  return session;
}

interface DatabaseSessionStoreOptions {
  readonly db?: DatabaseConnection;
}

interface SessionTransactionState {
  active: boolean;
  readonly upserts: Map<string, Session>;
  readonly originals: Map<string, string>;
  readonly removals: Set<string>;
}

function normalizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) {
    return undefined;
  }
  if (!Number.isInteger(limit) || limit < 0) {
    throw new InvalidSessionLimitError();
  }
  return limit;
}

function encodeData(session: Session): string {
  const data: SessionData = {
    workspaceGrantIds: session.workspaceGrantIds,
    fork: session.fork,
    sideChat: session.sideChat,
    executionMode: session.executionMode,
    permissionLevel: session.permissionLevel,
    reasoning: session.reasoning,
    modelEntryId: session.modelEntryId,
    childrenIds: session.childrenIds,
    isSubagent: session.isSubagent,
  };
  return JSON.stringify(data);
}

function decodeData(row: Pick<SessionRow, "data">): SessionData {
  return JSON.parse(row.data) as SessionData;
}

export function rowToSession(row: SessionRow): Session {
  return decodeSession(
    row,
    row.remote_workspace === null
      ? undefined
      : validateBinding(JSON.parse(row.remote_workspace)),
  );
}

function listedSession(row: SessionRow): Session | undefined {
  if (row.remote_workspace === null) return decodeSession(row);
  const binding = listedBinding(row.remote_workspace);
  return binding && decodeSession(row, binding);
}

/** Expand a limited query only when damaged rows would hide later results. */
export function listSessionRows<Row extends SessionRow, Item>(
  limit: number | undefined,
  load: (size: number) => Row[],
  project: (session: Session, row: Row) => Item,
): Item[] {
  if (limit === 0) return [];
  let size = limit ?? -1;
  for (;;) {
    const rows = load(size);
    const result: Item[] = [];
    for (const row of rows) {
      const session = listedSession(row);
      if (session) result.push(project(session, row));
      if (result.length === limit) return result;
    }
    if (rows.length !== size) return result;
    size *= 2;
  }
}

function decodeSession(
  row: SessionRow,
  remoteWorkspace?: Session["remoteWorkspace"],
): Session {
  const data = decodeData(row);
  return {
    id: row.id,
    ...(remoteWorkspace && { remoteWorkspace }),
    ...(data.workspaceGrantIds && {
      workspaceGrantIds: data.workspaceGrantIds,
    }),
    projectId: row.project_id,
    workingDirectory: row.working_directory,
    ...(row.workspace_directory === null
      ? {}
      : { workspaceDirectory: row.workspace_directory }),
    ...(row.workspace_directory && row.additional_workspace_directories
      ? {
          additionalWorkspaceDirectories: JSON.parse(
            row.additional_workspace_directories,
          ) as string[],
        }
      : {}),
    ...(row.pending_working_directory === null
      ? {}
      : { pendingWorkingDirectory: row.pending_working_directory }),
    title: row.title ?? "",
    agentName: row.agent ?? "default",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status,
    stats: {
      messageCount: row.message_count,
      lastMessageAt: row.last_message_at ?? undefined,
    },
    parentId: row.parent_id ?? undefined,
    ...(data.fork ? { fork: data.fork } : {}),
    ...(data.sideChat ? { sideChat: data.sideChat } : {}),
    executionMode: data.executionMode,
    permissionLevel: data.permissionLevel,
    reasoning: data.reasoning,
    modelEntryId: data.modelEntryId,
    childrenIds: data.childrenIds ?? [],
    isSubagent: data.isSubagent ?? row.parent_id !== null,
  };
}

function cloneSession(session: Session): Session {
  return structuredClone(session);
}

function sortByUpdatedAtDesc(left: Session, right: Session): number {
  if (right.updatedAt !== left.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }
  return right.createdAt - left.createdAt;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE");
}

export function createDatabaseSessionStore(
  options: DatabaseSessionStoreOptions = {},
): SessionStore {
  const db = options.db ?? getDatabase();
  let activeTransaction = false;
  const settingsRow = db.prepare<Pick<SessionRow, "data">>(
    `SELECT data FROM ${schema.session.tableName} WHERE id = ?`,
  );

  function insertRow(session: Session): void {
    try {
      db.prepare(
        `INSERT INTO ${schema.session.tableName}
          (id, project_id, working_directory, remote_workspace, workspace_directory, additional_workspace_directories, pending_working_directory, agent, parent_id, title, status, created_at, updated_at, message_count, last_message_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        session.id,
        session.projectId,
        session.workingDirectory,
        encodeRemoteWorkspace(session),
        session.workspaceDirectory ?? null,
        encodeAdditionalWorkspaces(session),
        session.pendingWorkingDirectory ?? null,
        session.agentName,
        session.parentId ?? null,
        session.title,
        session.status,
        session.createdAt,
        session.updatedAt,
        session.stats.messageCount,
        session.stats.lastMessageAt ?? null,
        encodeData(session),
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new DuplicateSessionError(session.id);
      }
      throw error;
    }
  }

  function writeRow(session: Session): void {
    db.prepare(
      `UPDATE ${schema.session.tableName}
       SET project_id = ?, working_directory = ?, workspace_directory = ?, additional_workspace_directories = ?, pending_working_directory = ?,
           agent = ?, parent_id = ?, title = ?, status = ?,
           created_at = ?, updated_at = ?, message_count = ?, last_message_at = ?, data = ?
       WHERE id = ?`,
    ).run(
      session.projectId,
      session.workingDirectory,
      session.workspaceDirectory ?? null,
      encodeAdditionalWorkspaces(session),
      session.pendingWorkingDirectory ?? null,
      session.agentName,
      session.parentId ?? null,
      session.title,
      session.status,
      session.createdAt,
      session.updatedAt,
      session.stats.messageCount,
      session.stats.lastMessageAt ?? null,
      encodeData(session),
      session.id,
    );
  }

  function upsertRow(session: Session): void {
    db.prepare(
      `INSERT INTO ${schema.session.tableName}
        (id, project_id, working_directory, remote_workspace, workspace_directory, additional_workspace_directories, pending_working_directory, agent, parent_id, title, status, created_at, updated_at, message_count, last_message_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        working_directory = excluded.working_directory,
        workspace_directory = excluded.workspace_directory,
        additional_workspace_directories = excluded.additional_workspace_directories,
        pending_working_directory = excluded.pending_working_directory,
        agent = excluded.agent,
        parent_id = excluded.parent_id,
        title = excluded.title,
        status = excluded.status,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        message_count = excluded.message_count,
        last_message_at = excluded.last_message_at,
        data = excluded.data`,
    ).run(
      session.id,
      session.projectId,
      session.workingDirectory,
      encodeRemoteWorkspace(session),
      session.workspaceDirectory ?? null,
      encodeAdditionalWorkspaces(session),
      session.pendingWorkingDirectory ?? null,
      session.agentName,
      session.parentId ?? null,
      session.title,
      session.status,
      session.createdAt,
      session.updatedAt,
      session.stats.messageCount,
      session.stats.lastMessageAt ?? null,
      encodeData(session),
    );
  }

  function getRow(sessionId: string): Session | null {
    const row = db
      .prepare<SessionRow>(
        `SELECT * FROM ${schema.session.tableName} WHERE id = ?`,
      )
      .get(sessionId);
    return row ? rowToSession(row) : null;
  }

  async function withAsyncBoundary<T>(operation: () => T): Promise<T> {
    await Promise.resolve();
    return operation();
  }

  function assertStoreAvailable(transaction?: SessionTransactionState): void {
    if (transaction && !transaction.active) {
      throw new Error("Session transaction is no longer active");
    }
    if (!transaction && activeTransaction) {
      throw new Error(
        "Session transaction is active; use the provided transaction store",
      );
    }
  }

  function getTransactionSession(
    transaction: SessionTransactionState,
    sessionId: string,
  ): Session | null {
    if (transaction.removals.has(sessionId)) {
      return null;
    }
    const staged = transaction.upserts.get(sessionId);
    if (staged) {
      return cloneSession(staged);
    }
    const session = getRow(sessionId);
    if (!transaction.originals.has(sessionId)) {
      transaction.originals.set(sessionId, JSON.stringify(session));
    }
    return session ? cloneSession(session) : null;
  }

  function listTransactionSessions(
    transaction: SessionTransactionState,
  ): Session[] {
    const rows = db
      .prepare<SessionRow>(`SELECT * FROM ${schema.session.tableName}`)
      .all();
    const sessions = new Map<string, Session>();
    for (const row of rows) {
      const session = listedSession(row);
      if (session) sessions.set(row.id, session);
    }
    for (const sessionId of transaction.removals) {
      sessions.delete(sessionId);
    }
    for (const [sessionId, session] of transaction.upserts) {
      sessions.set(sessionId, cloneSession(session));
    }
    return Array.from(sessions.values());
  }

  function commitTransaction(
    transaction: SessionTransactionState,
  ): Promise<void> {
    return runWriteTransaction(db, () => {
      // Staging may await application work. Reject stale replacement; never replay it.
      for (const sessionId of new Set([
        ...transaction.removals,
        ...transaction.upserts.keys(),
      ])) {
        if (
          JSON.stringify(getRow(sessionId)) !==
          transaction.originals.get(sessionId)
        ) {
          throw new Error(`Session ${sessionId} changed during transaction`);
        }
      }
      for (const sessionId of transaction.removals) {
        db.prepare(`DELETE FROM ${schema.session.tableName} WHERE id = ?`).run(
          sessionId,
        );
      }
      for (const session of transaction.upserts.values()) upsertRow(session);
    });
  }

  async function withWriteBoundary<T>(
    operation: () => T,
    transaction?: SessionTransactionState,
  ): Promise<T> {
    assertStoreAvailable(transaction);
    return transaction
      ? withAsyncBoundary(operation)
      : runWriteTransaction(db, operation);
  }

  function createStore(transaction?: SessionTransactionState): SessionStore {
    const store: SessionStore = {
      readSettings(sessionId) {
        if (transaction) {
          const session = getTransactionSession(transaction, sessionId);
          if (!session) throw new SessionNotFoundError(sessionId);
          return effectiveSessionSettings(session);
        }
        const row = settingsRow.get(sessionId);
        if (!row) throw new SessionNotFoundError(sessionId);
        return effectiveSessionSettings(decodeData(row));
      },

      insert(session: Session): Promise<void> {
        return withWriteBoundary(() => {
          if (transaction) {
            if (getTransactionSession(transaction, session.id)) {
              throw new DuplicateSessionError(session.id);
            }
            transaction.removals.delete(session.id);
            transaction.upserts.set(session.id, cloneSession(session));
            return;
          }
          insertRow(session);
        }, transaction);
      },

      get(sessionId: string): Promise<Session | null> {
        return withAsyncBoundary(() => {
          assertStoreAvailable(transaction);
          const session = transaction
            ? getTransactionSession(transaction, sessionId)
            : getRow(sessionId);
          return session ? cloneSession(session) : null;
        });
      },

      listByProject(
        projectId: string,
        options: ListSessionOptions = {},
      ): Promise<Session[]> {
        return withAsyncBoundary(() => {
          assertStoreAvailable(transaction);
          const limit = normalizeLimit(options.limit);
          if (transaction) {
            return listTransactionSessions(transaction)
              .filter((session) => session.projectId === projectId)
              .filter(
                (session) =>
                  options.status === undefined ||
                  session.status === options.status,
              )
              .sort(sortByUpdatedAtDesc)
              .slice(0, limit)
              .map(cloneSession);
          }
          const clauses = ["project_id = ?"];
          const params: (string | number)[] = [projectId];
          if (options.status !== undefined) {
            clauses.push("status = ?");
            params.push(options.status);
          }
          const query = db.prepare<SessionRow>(
            `SELECT * FROM ${schema.session.tableName}
             WHERE ${clauses.join(" AND ")}
             ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
          );
          return listSessionRows(
            limit,
            (size) => query.all(...params, size),
            cloneSession,
          );
        });
      },

      listByWorkingDirectory(
        workingDirectory: string,
        options: ListSessionOptions = {},
      ): Promise<Session[]> {
        return withAsyncBoundary(() => {
          assertStoreAvailable(transaction);
          const limit = normalizeLimit(options.limit);
          if (transaction) {
            return listTransactionSessions(transaction)
              .filter((session) =>
                isSessionInWorkingDirectory(session, workingDirectory),
              )
              .filter(
                (session) =>
                  options.status === undefined ||
                  session.status === options.status,
              )
              .sort(sortByUpdatedAtDesc)
              .slice(0, limit)
              .map(cloneSession);
          }
          const clauses: string[] = [];
          const params: (string | number)[] = [];
          if (options.status !== undefined) {
            clauses.push("status = ?");
            params.push(options.status);
          }
          const where =
            clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
          const rows = db
            .prepare<SessionRow>(
              `SELECT * FROM ${schema.session.tableName}
               ${where}
               ORDER BY updated_at DESC, created_at DESC`,
            )
            .all(...params);
          return rows
            .map(listedSession)
            .filter((session) => session !== undefined)
            .filter((session) =>
              isSessionInWorkingDirectory(session, workingDirectory),
            )
            .slice(0, limit)
            .map(cloneSession);
        });
      },

      listChildren(
        parentId: string,
        options: ListSessionOptions = {},
      ): Promise<Session[]> {
        return withAsyncBoundary(() => {
          assertStoreAvailable(transaction);
          const limit = normalizeLimit(options.limit);
          if (transaction) {
            return listTransactionSessions(transaction)
              .filter((session) => session.parentId === parentId)
              .filter(
                (session) =>
                  options.status === undefined ||
                  session.status === options.status,
              )
              .sort(sortByUpdatedAtDesc)
              .slice(0, limit)
              .map(cloneSession);
          }
          const clauses = ["parent_id = ?"];
          const params: (string | number)[] = [parentId];
          if (options.status !== undefined) {
            clauses.push("status = ?");
            params.push(options.status);
          }
          const query = db.prepare<SessionRow>(
            `SELECT * FROM ${schema.session.tableName}
             WHERE ${clauses.join(" AND ")}
             ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
          );
          return listSessionRows(
            limit,
            (size) => query.all(...params, size),
            cloneSession,
          );
        });
      },

      getRecent(limit: number): Promise<Session[]> {
        return withAsyncBoundary(() => {
          assertStoreAvailable(transaction);
          const normalizedLimit = normalizeLimit(limit) ?? 0;
          if (transaction) {
            return listTransactionSessions(transaction)
              .filter(isUserFacingSession)
              .sort(sortByUpdatedAtDesc)
              .slice(0, normalizedLimit)
              .map(cloneSession);
          }
          const query = db.prepare<SessionRow>(
            `SELECT * FROM ${schema.session.tableName}
             WHERE parent_id IS NULL AND json_extract(data, '$.sideChat') IS NULL
             ORDER BY updated_at DESC, created_at DESC
             LIMIT ?`,
          );
          return listSessionRows(
            normalizedLimit,
            (size) => query.all(size),
            cloneSession,
          );
        });
      },

      update(
        sessionId: string,
        patch: Partial<Session>,
        condition?: {
          readonly expectedTitle?: string;
          readonly expectedModelEntryId?: string;
        },
      ): Promise<Session> {
        return withWriteBoundary(() => {
          const existing = transaction
            ? getTransactionSession(transaction, sessionId)
            : getRow(sessionId);
          if (!existing) {
            throw new SessionNotFoundError(sessionId);
          }
          if (
            condition &&
            ((condition.expectedTitle !== undefined &&
              (existing.title !== condition.expectedTitle ||
                existing.status !== "active")) ||
              (Object.hasOwn(condition, "expectedModelEntryId") &&
                existing.modelEntryId !== condition.expectedModelEntryId))
          ) {
            return cloneSession(existing);
          }
          checkSessionPatch(existing, patch);
          const updated: Session = {
            ...existing,
            ...patch,
            id: existing.id,
            stats: patch.stats ? { ...patch.stats } : existing.stats,
            childrenIds: patch.childrenIds
              ? [...patch.childrenIds]
              : existing.childrenIds,
          };
          if (transaction) {
            transaction.removals.delete(sessionId);
            transaction.upserts.set(sessionId, cloneSession(updated));
          } else {
            writeRow(updated);
          }
          return cloneSession(updated);
        }, transaction);
      },

      recordWorkingDirectory(
        sessionId: string,
        input: SessionWorkingDirectoryInput,
      ): Promise<Session> {
        return withWriteBoundary(() => {
          const existing = transaction
            ? getTransactionSession(transaction, sessionId)
            : getRow(sessionId);
          if (!existing) {
            throw new SessionNotFoundError(sessionId);
          }
          const updated: Session = {
            ...withSessionWorkingDirectory(existing, input),
            updatedAt: input.updatedAt,
          };
          if (transaction) {
            transaction.upserts.set(sessionId, cloneSession(updated));
          } else {
            writeRow(updated);
          }
          return cloneSession(updated);
        }, transaction);
      },

      remove(sessionId: string): Promise<void> {
        return withWriteBoundary(() => {
          if (transaction) {
            getTransactionSession(transaction, sessionId);
            transaction.upserts.delete(sessionId);
            transaction.removals.add(sessionId);
            return;
          }
          db.prepare(
            `DELETE FROM ${schema.session.tableName} WHERE id = ?`,
          ).run(sessionId);
        }, transaction);
      },

      async withTransaction<T>(
        operation: (store: SessionStore) => Promise<T>,
      ): Promise<T> {
        assertStoreAvailable(transaction);
        if (activeTransaction) {
          throw new Error("Nested session transactions are not supported");
        }
        activeTransaction = true;
        const state: SessionTransactionState = {
          active: true,
          upserts: new Map(),
          originals: new Map(),
          removals: new Set(),
        };
        let result: T;
        try {
          result = await operation(createStore(state));
        } finally {
          // Only application staging owns this guard. The frozen commit joins
          // the shared FIFO; unrelated sessions may proceed while it waits.
          state.active = false;
          activeTransaction = false;
        }
        await commitTransaction(state);
        return result;
      },
    };

    return store;
  }

  return createStore();
}
