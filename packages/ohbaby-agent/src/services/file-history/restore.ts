import {
  SESSION_RUNNING_ERROR_CODE,
  REWIND_FILES_CONFLICT_ERROR_CODE,
  REWIND_FILES_FAILED_ERROR_CODE,
  REWIND_UNDO_EXPIRED_ERROR_CODE,
  type UiPreviewRewindResult,
  type UiRewindSkipReason,
  type UiRewindSkippedFile,
} from "ohbaby-sdk";
import { fileHistoryRestoreFailed } from "../../observability/events.js";
import type { Logger } from "../../observability/logger.js";
import type { DatabaseConnection } from "../database/index.js";
import { withFileLock } from "../../tools/utils/file-locks.js";
import { type FileVersion } from "../../tools/utils/file-versions.js";
import { WRITE_MAX_BYTES } from "../../tools/utils/mutation-budgets.js";
import {
  deleteFileIfUnchanged,
  filePathKind,
  hashFile,
  readBackupBytes,
  verifyFileParent,
  writeTextFileAtomic,
} from "../../tools/utils/text-files.js";
import { contentHash, hasBlob, readBlob, storeBlob } from "./blobs.js";
import { affectedRuns, listFileHistory, type FileHistoryRow } from "./store.js";

export type RewindAccess = (
  path: string,
) => Promise<"inside" | "outside" | "denied">;
export interface RewindFile {
  path: string;
  beforeHash: string | null;
  afterHash: string | null;
  mode?: number;
}
interface Target {
  path: string;
  target: string | null;
  expected: string | null;
  mode?: number;
  noBackup?: boolean;
}
interface PlanItem extends Target {
  current: string | null;
  version?: FileVersion;
  currentMode?: number;
  conflict?: "modified" | "outside-workspace";
  unavailable?: UiRewindSkipReason;
}
export interface FilePlan {
  items: PlanItem[];
  preview: UiPreviewRewindResult;
}

export function rewindConflict(): Error {
  return Object.assign(
    new Error(
      "The rewind plan changed or requires confirmation. Review the current files before retrying.",
    ),
    { code: REWIND_FILES_CONFLICT_ERROR_CODE },
  );
}

export function undoExpired(
  reason = "This rewind can no longer be undone.",
): Error {
  return Object.assign(new Error(reason), {
    code: REWIND_UNDO_EXPIRED_ERROR_CODE,
  });
}

function failed(error: unknown, uncertain: string[]): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return Object.assign(
    new Error(
      `File rewind failed. ${detail}${uncertain.length ? " Could not roll back " + uncertain.join(", ") : ""}`,
    ),
    { code: REWIND_FILES_FAILED_ERROR_CODE, cause: error },
  );
}

async function inspect(
  path: string,
  location: Awaited<ReturnType<RewindAccess>>,
): Promise<"absent" | "file" | "not-a-file" | "unreadable"> {
  if (!(await verifyFileParent(path))) return "not-a-file";
  if (location === "denied") return "unreadable";
  const kind = await filePathKind(path);
  return kind === "other" ? "not-a-file" : kind;
}

async function checkTarget(
  sessionId: string,
  target: Target,
  access: RewindAccess,
  buffer: Buffer,
  undo: boolean,
): Promise<PlanItem> {
  const item: PlanItem = { ...target, current: null };
  try {
    const location = await access(item.path);
    const kind = await inspect(item.path, location);
    if (kind === "not-a-file" || kind === "unreadable")
      return { ...item, unavailable: kind };
    if (kind === "file") {
      const { hash, version, mode } = await hashFile(item.path, buffer);
      item.current = hash;
      item.version = version;
      item.currentMode = mode;
    }
    if (!undo && !item.noBackup && item.current === item.target) return item;
    if (item.noBackup) item.unavailable = "no-backup";
    else if (item.target && !(await hasBlob(sessionId, item.target)))
      item.unavailable = "backup-lost";
    else if (item.version && Number(item.version[2]) > WRITE_MAX_BYTES)
      item.unavailable = "unreadable";
    else if (!undo && location === "outside")
      item.conflict = "outside-workspace";
    else if (item.current !== item.expected) item.conflict = "modified";
  } catch {
    item.unavailable = "unreadable";
  }
  return item;
}

export function rewindRecords(
  db: DatabaseConnection,
  sessionId: string,
  roots: Iterable<string>,
): { runs: string[]; rows: FileHistoryRow[] } {
  const runs = affectedRuns(db, sessionId, roots);
  return { runs, rows: listFileHistory(db, sessionId, runs) };
}

export async function planRewindFiles(
  db: DatabaseConnection,
  scope: {
    sessionId: string;
    promptId: string;
    revision: number;
    promptIds: string[];
    runIds: Iterable<string>;
  },
  access: RewindAccess,
): Promise<FilePlan> {
  const { sessionId, promptId, revision, promptIds } = scope;
  const { runs, rows } = rewindRecords(db, sessionId, scope.runIds);
  const buffer = Buffer.alloc(rows.length ? 64 * 1024 : 0);
  const checked: PlanItem[] = [];
  const groups = new Map<string, FileHistoryRow[]>();
  for (const row of rows) {
    const group = groups.get(row.path) ?? [];
    group.push(row);
    groups.set(row.path, group);
  }
  for (const [path, group] of groups) {
    const first = group[0];
    const latest = group.reduce((a, b) => (a.writeSeq > b.writeSeq ? a : b));
    const target = {
      path,
      target: first.beforeHash,
      noBackup: first.backupState === "none",
      expected: latest.afterHash,
    };
    checked.push(
      await withFileLock(path, () =>
        checkTarget(sessionId, target, access, buffer, false),
      ),
    );
  }
  const planHash = contentHash(
    JSON.stringify({
      sessionId,
      promptId,
      revision,
      promptIds,
      runs,
      rows,
      checked,
    }),
  );
  const items = checked.filter(
    (item) => item.unavailable !== undefined || item.current !== item.target,
  );
  const unavailable: UiRewindSkippedFile[] = [];
  const conflicts: {
    path: string;
    reason: "modified" | "outside-workspace";
  }[] = [];
  for (const item of items) {
    if (item.unavailable)
      unavailable.push({ path: item.path, reason: item.unavailable });
    else if (item.conflict)
      conflicts.push({ path: item.path, reason: item.conflict });
  }
  return {
    items,
    preview: {
      planHash,
      changedFileCount: items.length,
      conflicts,
      unavailable,
    },
  };
}

export async function planUndoFiles(
  sessionId: string,
  log: readonly RewindFile[],
  rows: FileHistoryRow[],
  access: RewindAccess,
): Promise<PlanItem[]> {
  const targets = new Map<string, Target>();
  for (const entry of log)
    targets.set(entry.path, {
      path: entry.path,
      target: entry.beforeHash,
      expected: entry.afterHash,
      mode: entry.mode,
    });
  const last = new Map<string, number>();
  for (const row of rows) {
    const prior = targets.get(row.path);
    if (
      row.backupState === "none" ||
      (prior && prior.expected !== row.beforeHash) ||
      (last.get(row.path) ?? 0) >= row.id
    )
      throw undoExpired(
        "File history is incomplete or overlapping. Undo is unavailable.",
      );
    if (prior) prior.expected = row.afterHash;
    else
      targets.set(row.path, {
        path: row.path,
        target: row.beforeHash,
        expected: row.afterHash,
      });
    last.set(row.path, row.writeSeq);
  }
  const items: PlanItem[] = [];
  const buffer = Buffer.alloc(targets.size ? 64 * 1024 : 0);
  for (const target of targets.values()) {
    const item = await withFileLock(target.path, () =>
      checkTarget(sessionId, target, access, buffer, true),
    );
    if (item.conflict || item.unavailable)
      throw undoExpired("Files changed or a backup is unavailable.");
    if (item.current !== item.target) items.push(item);
  }
  return items;
}

async function publishFile(
  sessionId: string,
  path: string,
  target: string | null,
  previous: FileVersion | undefined,
  access: RewindAccess,
  mode?: number,
): Promise<void> {
  const bytes = target === null ? undefined : await readBlob(sessionId, target);
  // Backing up and loading content can yield while a parent is being replaced.
  if (
    (await inspect(path, await access(path))) !== (previous ? "file" : "absent")
  )
    throw new Error(`Path or access changed for ${path}`);
  if (bytes !== undefined)
    await writeTextFileAtomic(path, bytes, previous, undefined, mode);
  else if (previous) await deleteFileIfUnchanged(path, previous);
}

/** Keep the reverse log pinned until the conversation transaction commits or compensation finishes. */
export async function applyFilePlan<T>(
  sessionId: string,
  items: readonly PlanItem[],
  access: RewindAccess,
  commit: (log: RewindFile[]) => Promise<T>,
  logger?: Logger,
): Promise<T> {
  const log: RewindFile[] = [];
  const releases: (() => void)[] = [];
  let activePath: string | undefined;
  try {
    for (const item of items) {
      if (item.unavailable) continue;
      const { path, version, current, target } = item;
      activePath = path;
      await withFileLock(path, async () => {
        const kind = await inspect(path, await access(path));
        if (kind !== (version ? "file" : "absent"))
          throw new Error(`Path or access changed for ${path}`);
        if (version) {
          const bytes = await readBackupBytes(path, version);
          if (contentHash(bytes) !== current)
            throw new Error(`File changed at ${path}`);
          const saved = await storeBlob(sessionId, bytes);
          releases.push(() => {
            saved.release();
          });
        }
        await publishFile(sessionId, path, target, version, access, item.mode);
        log.push({
          path,
          beforeHash: current,
          afterHash: target,
          mode: item.currentMode,
        });
      });
    }
    activePath = undefined;
    return await commit(log);
  } catch (error) {
    const uncertain: string[] = [];
    for (const entry of log.reverse()) {
      const { path, beforeHash, afterHash, mode } = entry;
      try {
        await withFileLock(path, async () => {
          const kind = await inspect(path, await access(path));
          if (kind !== (afterHash === null ? "absent" : "file"))
            throw new Error("Path changed");
          const current = kind === "file" ? await hashFile(path) : undefined;
          if ((current?.hash ?? null) !== afterHash)
            throw new Error("File changed");
          await publishFile(
            sessionId,
            path,
            beforeHash,
            current?.version,
            access,
            mode,
          );
        });
      } catch (rollbackError) {
        logger?.emit(fileHistoryRestoreFailed, {
          sessionId,
          path,
          rollback: true,
          error: rollbackError,
        });
        uncertain.push(path);
      }
    }
    if (
      !uncertain.length &&
      error instanceof Error &&
      "code" in error &&
      [
        SESSION_RUNNING_ERROR_CODE,
        REWIND_UNDO_EXPIRED_ERROR_CODE,
        REWIND_FILES_CONFLICT_ERROR_CODE,
      ].includes(String(error.code))
    )
      throw error;
    logger?.emit(fileHistoryRestoreFailed, {
      sessionId,
      path: activePath,
      rollback: false,
      error,
    });
    throw failed(error, uncertain);
  } finally {
    for (const release of releases) release();
  }
}
