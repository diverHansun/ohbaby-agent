import { isDeepStrictEqual } from "node:util";
import { isDefaultDirectory } from "../../paths/default-directory.js";
import {
  getDatabase,
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";
import { readActiveMainSession, readSessionRow } from "./database-store.js";
import {
  createRemoteWorkspace,
  invalidBinding,
  listedBinding,
  replaceDirectories,
  remoteWorkspaceSummary,
  validateBinding,
  type RemoteDirectory,
  type RemoteSessionWorkspace,
} from "./remote-binding.js";
import type { Session } from "./types.js";

export {
  createRemoteWorkspace,
  remoteFsId,
  remoteWorkspaceGroup,
  remoteWorkspaceSummary,
  type RemoteDirectory,
  type RemoteSessionWorkspace,
  type VerifiedSshTarget,
} from "./remote-binding.js";

export function readRemoteWorkspace(
  sessionId: string,
  db = getDatabase(),
): RemoteSessionWorkspace | undefined {
  return readSessionRow(db, sessionId)?.remoteWorkspace;
}

/** Called during prompt admission. A rejected first send leaves no remote grant. */
export function bindInitialRemoteWorkspace(
  db: DatabaseConnection,
  sessionId: string,
  selection: RemoteSessionWorkspace,
): void {
  const session = readActiveMainSession(db, sessionId);
  if (
    session.remoteWorkspace ||
    session.workspaceDirectory ||
    session.pendingWorkingDirectory ||
    !isDefaultDirectory(session.workingDirectory) ||
    session.stats.messageCount ||
    db
      .prepare(
        `SELECT 1 FROM prompt_submission WHERE session_id = ?
      UNION ALL SELECT 1 FROM message WHERE session_id = ?
      UNION ALL SELECT 1 FROM run_ledger WHERE session_id = ? LIMIT 1`,
      )
      .get(sessionId, sessionId, sessionId)
  )
    invalidBinding();
  const initial = createRemoteWorkspace(
    selection.target,
    selection.directories,
  );
  if (!isDeepStrictEqual(selection, initial)) invalidBinding();
  db.prepare("UPDATE session SET remote_workspace = ? WHERE id = ?").run(
    JSON.stringify(initial),
    sessionId,
  );
}

export type RemoteWorkspaceChange =
  | { readonly directories: readonly (string | RemoteDirectory)[] }
  | { readonly disconnected: boolean };

export function commitRemoteWorkspace(
  sessionId: string,
  expected: RemoteSessionWorkspace,
  change: RemoteWorkspaceChange,
  check?: () => void,
  db = getDatabase(),
  now: () => number = Date.now,
): Promise<Session> {
  return runWriteTransaction(db, () => {
    check?.();
    const session = readActiveMainSession(db, sessionId);
    const current = session.remoteWorkspace;
    if (!current || !isDeepStrictEqual(current, expected)) invalidBinding();
    let next: RemoteSessionWorkspace;
    if ("disconnected" in change) {
      if (current.disconnected === change.disconnected) return session;
      next = validateBinding({
        ...current,
        disconnected: change.disconnected,
        accessVersion: current.accessVersion + 1,
      });
    } else {
      next = replaceDirectories(current, change.directories);
      if (isDeepStrictEqual(current, next)) return session;
    }
    const updatedAt = now();
    db.prepare(
      "UPDATE session SET remote_workspace = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(next), updatedAt, sessionId);
    return { ...session, remoteWorkspace: next, updatedAt };
  });
}

type RemoteGroup = import("ohbaby-sdk").UiSshGroup & {
  readonly sessionId: string;
};

/** Sidebar groups follow the most recently updated active root, without SSH. */
export function listRemoteGroups(db = getDatabase()): readonly RemoteGroup[] {
  const rows = db
    .prepare<{ id: string; remote_workspace: string; updated_at: number }>(
      `
    SELECT id, remote_workspace, updated_at FROM session
    WHERE remote_workspace IS NOT NULL AND status = 'active' AND parent_id IS NULL
      AND json_extract(data,'$.sideChat') IS NULL
    ORDER BY updated_at DESC, id DESC`,
    )
    .all();
  const groups = new Map<string, RemoteGroup>();
  for (const row of rows) {
    const binding = listedBinding(row.remote_workspace);
    if (!binding) continue;
    const { label, directories } = remoteWorkspaceSummary(binding);
    const primary = directories.at(0);
    if (primary && !groups.has(primary.groupId))
      groups.set(primary.groupId, {
        groupId: primary.groupId,
        label,
        path: primary.path,
        sessionId: row.id,
        updatedAt: row.updated_at,
      });
  }
  return [...groups.values()];
}
