import type { FileHistoryRecorder } from "../../core/tool-scheduler/types.js";
import {
  fileHistoryBackupFailed,
  fileHistoryCommitFailed,
} from "../../observability/events.js";
import type { Logger } from "../../observability/logger.js";
import {
  assertMutationBudget,
  WRITE_MAX_BYTES,
} from "../../tools/utils/mutation-budgets.js";
import type { DatabaseConnection } from "../database/index.js";
import type { SessionManager } from "../session/index.js";
import { contentHash, storeBlob } from "./blobs.js";
import {
  flagIncompleteHistory,
  hasFileHistory,
  recordFileWrite,
} from "./store.js";

const skipped = {
  commit: (): Promise<void> => Promise.resolve(),
  discard: (): Promise<void> => Promise.resolve(),
};

export function createFileHistoryRecorder({
  db,
  sessionManager,
  logger,
  now = Date.now,
}: {
  db: DatabaseConnection;
  sessionManager: Pick<SessionManager, "get">;
  logger?: Logger;
  now?: () => number;
}): FileHistoryRecorder {
  return {
    async prepare({
      owner,
      path,
      version,
      original,
      readBounded,
    }): ReturnType<FileHistoryRecorder["prepare"]> {
      if (!owner?.rootSessionId || !owner.rootRunId) return skipped;
      const { rootSessionId: sessionId, rootRunId } = owner;
      const key = { sessionId, rootRunId, path };
      const diagnostic = { sessionId, runId: rootRunId, path };
      const markIncomplete = (): Promise<void> =>
        flagIncompleteHistory(db, key).catch((failure: unknown) => {
          logger?.emit(fileHistoryCommitFailed, {
            ...diagnostic,
            error: failure,
          });
        });
      let existing: boolean;
      try {
        if ((await sessionManager.get(owner.sessionId))?.sideChat)
          return skipped;
        existing = hasFileHistory(db, key);
      } catch (error) {
        logger?.emit(fileHistoryBackupFailed, {
          ...diagnostic,
          error,
          tooLarge: false,
        });
        return { ...skipped, commit: markIncomplete };
      }

      let blob: Awaited<ReturnType<typeof storeBlob>> | undefined;
      if (!existing && version) {
        const size = Number(version[2]);
        try {
          assertMutationBudget("File backup", size, WRITE_MAX_BYTES);
          blob = await storeBlob(
            sessionId,
            original ??
              (await readBounded({
                filePath: path,
                limit: WRITE_MAX_BYTES,
                label: "File backup",
                expected: version,
                noFollow: true,
              })),
          );
        } catch (error) {
          logger?.emit(fileHistoryBackupFailed, {
            ...diagnostic,
            error,
            tooLarge: size > WRITE_MAX_BYTES,
          });
        }
      }

      return {
        async commit(written): Promise<void> {
          try {
            await recordFileWrite(
              db,
              key,
              contentHash(written),
              existing
                ? undefined
                : {
                    backupState: blob ? "stored" : version ? "none" : "absent",
                    beforeHash: blob?.hash ?? null,
                    createdAt: now(),
                  },
            );
          } catch (error) {
            logger?.emit(fileHistoryCommitFailed, { ...diagnostic, error });
            await markIncomplete();
          } finally {
            blob?.release();
          }
        },
        discard(): Promise<void> {
          blob?.release();
          return Promise.resolve();
        },
      };
    },
  };
}
