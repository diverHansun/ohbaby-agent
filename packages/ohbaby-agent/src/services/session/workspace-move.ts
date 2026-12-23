import { SideChatUnsupportedError } from "./errors.js";
import {
  getDatabase,
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";
import {
  readSessionRow,
  writeSessionWorkspaceBinding,
  type SessionWorkspaceBinding,
} from "./database-store.js";
import {
  resolveSessionWorkspaceBinding,
  sameSessionDirectory,
} from "./working-directory.js";
import type { Session } from "./types.js";
import {
  resolveWorkspaceSelection,
  type SessionWorkspaceUpdate,
} from "./workspace-selection.js";

export type SessionWorkspaceMoveErrorCode =
  | "WORKSPACE_MOVE_STALE"
  | "SESSION_NOT_FOUND"
  | "SESSION_NOT_ROOT"
  | "SESSION_ARCHIVED";

export class SessionWorkspaceMoveError extends Error {
  constructor(
    readonly code: SessionWorkspaceMoveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionWorkspaceMoveError";
  }
}

export interface SessionWorkspaceMovePlan {
  readonly sessionId: string;
  readonly change: SessionWorkspaceUpdate;
  readonly leaveTo?: string;
  /** Only removal depends on an asynchronous reachability check. */
  readonly checkedWorkingDirectory?: string;
  readonly queueRoot: string;
  readonly needsQueueHandover: boolean;
}

function prepareMove(
  db: DatabaseConnection,
  sessionId: string,
  change: SessionWorkspaceUpdate,
  leaveTo?: string,
): { plan: SessionWorkspaceMovePlan; binding: SessionWorkspaceBinding } {
  const session = readSessionRow(db, sessionId);
  if (!session) {
    throw new SessionWorkspaceMoveError(
      "SESSION_NOT_FOUND",
      `Session not found: ${sessionId}`,
    );
  }
  assertMovable(session);
  if (session.remoteWorkspace) {
    throw new SessionWorkspaceMoveError(
      "WORKSPACE_MOVE_STALE",
      "This SSH session requires a remote workspace update. Refresh your client.",
    );
  }
  const selection = resolveWorkspaceSelection(session, change);
  const primary = selection.workspaceDirectory;
  const samePrimary =
    primary !== null && primary === session.workspaceDirectory;
  const binding: SessionWorkspaceBinding = {
    ...(samePrimary
      ? {
          workspaceDirectory: session.workspaceDirectory,
          pendingWorkingDirectory: session.pendingWorkingDirectory,
        }
      : resolveSessionWorkspaceBinding(session, primary, leaveTo)),
    additionalWorkspaceDirectories: selection.additionalWorkspaceDirectories,
  };
  const queueRoot = binding.pendingWorkingDirectory ?? session.workingDirectory;
  const needsQueueHandover =
    !samePrimary &&
    db
      .prepare<{ readonly scope_key: string }>(
        `SELECT DISTINCT scope_key FROM prompt_submission
         WHERE session_id = ? AND status = 'queued'`,
      )
      .all(sessionId)
      .some((row) => !sameSessionDirectory(row.scope_key, queueRoot));
  return {
    binding,
    plan: {
      sessionId,
      change,
      queueRoot,
      needsQueueHandover,
      ...(primary === null
        ? { checkedWorkingDirectory: session.workingDirectory, leaveTo }
        : {}),
    },
  };
}

/** The change must have already passed directory validation. */
export function planSessionWorkspaceMove(
  sessionId: string,
  change: SessionWorkspaceUpdate,
  db: DatabaseConnection = getDatabase(),
  leaveTo?: string,
): SessionWorkspaceMovePlan {
  return prepareMove(db, sessionId, change, leaveTo).plan;
}

/** Both direct commits and queue adoption call this inside the same transaction as their writes. */
export function applySessionWorkspaceMove(
  db: DatabaseConnection,
  plan: SessionWorkspaceMovePlan,
  now: number,
  adoptingScope?: string,
): Session {
  const current = prepareMove(db, plan.sessionId, plan.change, plan.leaveTo);
  if (
    current.plan.checkedWorkingDirectory !== plan.checkedWorkingDirectory ||
    current.plan.needsQueueHandover !== (adoptingScope !== undefined) ||
    (adoptingScope !== undefined &&
      !sameSessionDirectory(adoptingScope, current.plan.queueRoot))
  ) {
    throw new SessionWorkspaceMoveError(
      "WORKSPACE_MOVE_STALE",
      "The session changed while moving. Retry the workspace update.",
    );
  }
  return writeSessionWorkspaceBinding(db, plan.sessionId, current.binding, now);
}

export function commitSessionWorkspaceMove(
  plan: SessionWorkspaceMovePlan,
  db: DatabaseConnection = getDatabase(),
  now: () => number = Date.now,
): Promise<Session> {
  return runWriteTransaction(db, () =>
    applySessionWorkspaceMove(db, plan, now()),
  );
}

function assertMovable(session: Session): void {
  if (session.sideChat) throw new SideChatUnsupportedError();
  if (session.parentId !== undefined || session.isSubagent) {
    throw new SessionWorkspaceMoveError(
      "SESSION_NOT_ROOT",
      "Only root sessions can change workspace",
    );
  }
  if (session.status !== "active") {
    throw new SessionWorkspaceMoveError(
      "SESSION_ARCHIVED",
      "Archived sessions cannot change workspace",
    );
  }
}
