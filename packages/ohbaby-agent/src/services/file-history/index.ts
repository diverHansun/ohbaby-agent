import { fileHistoryCleanupFailed } from "../../observability/events.js";
import type { Logger } from "../../observability/logger.js";
import type { DatabaseConnection } from "../database/index.js";
import { pruneBlobs } from "./blobs.js";
import { pruneCompactedHistory, referencedHashes } from "./store.js";

export {
  applyFilePlan,
  planRewindFiles,
  planUndoFiles,
  rewindConflict,
  rewindRecords,
  undoExpired,
  type RewindAccess,
  type RewindFile,
} from "./restore.js";
export { createFileHistoryRecorder } from "./recorder.js";
export {
  deleteFileHistoryForRuns,
  listFileHistory,
  type FileHistoryRow,
} from "./store.js";

/** Run after main-context compaction and when an Undo manifest is retired. */
export async function cleanupFileHistory(
  db: DatabaseConnection,
  sessionId: string,
  logger?: Logger,
): Promise<void> {
  try {
    await pruneCompactedHistory(db, sessionId);
    await pruneBlobs(sessionId, () => referencedHashes(db, sessionId));
  } catch (error) {
    logger?.emit(fileHistoryCleanupFailed, { sessionId, error });
  }
}
