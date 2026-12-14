import {
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";

export interface FileHistoryKey {
  sessionId: string;
  rootRunId: string;
  path: string;
}

export interface FileHistoryRow extends FileHistoryKey {
  id: number;
  backupState: "stored" | "absent" | "none";
  beforeHash: string | null;
  afterHash: string;
  writeSeq: number;
  createdAt: number;
}

const columns = `id, session_id AS sessionId, root_run_id AS rootRunId, path,
  backup_state AS backupState, before_hash AS beforeHash, after_hash AS afterHash,
  write_seq AS writeSeq, created_at AS createdAt`;

export function hasFileHistory(
  db: DatabaseConnection,
  key: FileHistoryKey,
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM file_history
    WHERE session_id = ? AND root_run_id = ? AND path = ?`,
      )
      .get(key.sessionId, key.rootRunId, key.path) !== undefined
  );
}

export function recordFileWrite(
  db: DatabaseConnection,
  key: FileHistoryKey,
  afterHash: string,
  first?: Pick<FileHistoryRow, "backupState" | "beforeHash" | "createdAt">,
): Promise<void> {
  return runWriteTransaction(db, (tx) => {
    const [{ nextSeq }] = tx
      .prepare<{
        nextSeq: number;
      }>("SELECT COALESCE(MAX(write_seq), 0) + 1 AS nextSeq FROM file_history")
      .all();
    if (!first) {
      // A compaction between prepare and commit may have retired the record.
      // Never reinsert a reference to its potentially removed blob.
      tx.prepare(
        `UPDATE file_history SET after_hash = ?, write_seq = ?
        WHERE session_id = ? AND root_run_id = ? AND path = ?`,
      ).run(afterHash, nextSeq, key.sessionId, key.rootRunId, key.path);
      return;
    }
    tx.prepare(
      `INSERT INTO file_history
      (id, session_id, root_run_id, path, backup_state, before_hash, after_hash, write_seq, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, root_run_id, path) DO UPDATE SET
        after_hash = excluded.after_hash, write_seq = excluded.write_seq`,
    ).run(
      nextSeq,
      key.sessionId,
      key.rootRunId,
      key.path,
      first.backupState,
      first.beforeHash,
      afterHash,
      nextSeq,
      first.createdAt,
    );
  });
}

export async function flagIncompleteHistory(
  db: DatabaseConnection,
  key: FileHistoryKey,
): Promise<void> {
  await runWriteTransaction(db, (tx) => {
    tx.prepare(
      `UPDATE session SET rewind_undo=json_set(rewind_undo,'$.incomplete',1)
      WHERE id=? AND rewind_undo IS NOT NULL AND EXISTS (
        SELECT 1 FROM run_ledger r WHERE r.session_id=session.id AND r.context_scope_id IS NULL
          AND r.rowid > json_extract(session.rewind_undo,'$.lastRun')
          AND (r.run_id=? OR r.run_id IN (SELECT root_run_id FROM subagent_execution
            WHERE root_session_id=session.id AND child_run_id=?)))`,
    ).run(key.sessionId, key.rootRunId, key.rootRunId);
  });
}

export function affectedRuns(
  db: DatabaseConnection,
  sessionId: string,
  roots: Iterable<string>,
): string[] {
  return db
    .prepare<{ id: string }>(
      `WITH roots(id) AS (SELECT value FROM json_each(?))
    SELECT id FROM roots UNION SELECT child_run_id FROM subagent_execution
    WHERE root_session_id = ? AND root_run_id IN roots AND child_run_id IS NOT NULL AND rewound_at IS NULL
    ORDER BY id`,
    )
    .all(JSON.stringify([...roots]), sessionId)
    .map((row) => row.id);
}

export function listFileHistory(
  db: DatabaseConnection,
  sessionId: string,
  runIds: Iterable<string>,
): FileHistoryRow[] {
  return db
    .prepare<FileHistoryRow>(
      `SELECT ${columns} FROM file_history
    WHERE session_id = ? AND root_run_id IN (SELECT value FROM json_each(?)) ORDER BY id`,
    )
    .all(sessionId, JSON.stringify([...runIds]));
}

export function deleteFileHistoryForRuns(
  tx: DatabaseConnection,
  sessionId: string,
  runIds: Iterable<string>,
): void {
  tx.prepare(
    `DELETE FROM file_history
    WHERE session_id = ? AND root_run_id IN (SELECT value FROM json_each(?))`,
  ).run(sessionId, JSON.stringify([...runIds]));
}

export function pruneCompactedHistory(
  db: DatabaseConnection,
  sessionId: string,
): Promise<void> {
  return runWriteTransaction(db, (tx) => {
    tx.prepare(
      `DELETE FROM file_history WHERE session_id = ?
      AND (SELECT rewind_undo FROM session WHERE id = ?) IS NULL
      AND created_at < (
        SELECT MAX(m.created_at) FROM message m JOIN part p ON p.message_id = m.id
        WHERE m.session_id = ? AND m.context_scope_id IS NULL AND m.rewound_at IS NULL
          AND p.type = 'text' AND json_extract(p.data, '$.metadata.kind') = 'context-summary'
      )`,
    ).run(sessionId, sessionId, sessionId);
  });
}

export function referencedHashes(
  db: DatabaseConnection,
  sessionId: string,
): Set<string> {
  // The Undo manifest owns its JSON layout. Retain any digest it mentions.
  const rows = db
    .prepare<{ hash: string }>(
      `
    SELECT before_hash AS hash FROM file_history WHERE session_id = ? AND before_hash IS NOT NULL
    UNION
    SELECT j.atom AS hash FROM session s, json_tree(s.rewind_undo) j
      WHERE s.id = ? AND j.type = 'text' AND length(j.atom) = 64
  `,
    )
    .all(sessionId, sessionId);
  return new Set(rows.map((row) => row.hash));
}
