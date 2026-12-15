import type { DatabaseConnection } from "../database/index.js";
import type { RewindFile } from "../file-history/restore.js";

export interface RewindUndo {
  revision: number;
  rewoundAt: string;
  messageIds: string[];
  promptIds: string[];
  executionIds: string[];
  fileIds: number[];
  previousNotice: string | null;
  files: RewindFile[];
  replacementClientRequestId?: string;
  admission: number;
  lastRun: number;
  summaryIds: string[];
  partIds: string[];
  incomplete?: boolean;
}

export function readUndo(
  db: DatabaseConnection,
  sessionId: string,
): RewindUndo | undefined {
  const json = db
    .prepare<{
      rewind_undo: string | null;
    }>("SELECT rewind_undo FROM session WHERE id=?")
    .get(sessionId)?.rewind_undo;
  return json ? (JSON.parse(json) as RewindUndo) : undefined;
}

/** Expiring the manifest makes its original, hidden turns unreachable. */
export function expireUndo(
  tx: DatabaseConnection,
  sessionId: string,
  clientRequestId?: string,
): boolean {
  const undo = readUndo(tx, sessionId);
  if (
    !undo ||
    (clientRequestId !== undefined &&
      clientRequestId === undo.replacementClientRequestId)
  )
    return false;
  tx.prepare(
    "DELETE FROM file_history WHERE session_id=? AND id IN (SELECT value FROM json_each(?))",
  ).run(sessionId, JSON.stringify(undo.fileIds));
  tx.prepare("UPDATE session SET rewind_undo=NULL WHERE id=?").run(sessionId);
  return true;
}

export function saveUndo(
  tx: DatabaseConnection,
  sessionId: string,
  undo: RewindUndo,
): void {
  tx.prepare("UPDATE session SET rewind_undo=? WHERE id=?").run(
    JSON.stringify(undo),
    sessionId,
  );
}
