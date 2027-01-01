import { relative } from "node:path";
import {
  SessionWorkspaceMoveError,
  WorkspaceScopeError,
  normalizeWorkspaceSelection,
  type SessionWorkspaceUpdate,
  type CoreSession,
  type RestoreArchivedSessionInput,
  type DeletedSessionData,
  type GlobalSessionPage,
  type SessionWorkspaceMovePlan,
  type SessionSearchPage,
} from "ohbaby-agent";

/** Shared-database reads and writes behind the daemon's global session routes. */
export interface GlobalSessionCatalog {
  remoteGroups?(): readonly import("ohbaby-sdk").UiSshGroup[];
  list(input: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly status?: "active" | "archived";
  }): GlobalSessionPage;
  search(input: {
    readonly query: string;
    readonly order?: "desc" | "asc";
    readonly limit?: number;
    readonly cursor?: string;
  }): SessionSearchPage;
  restore(
    sessionId: string,
    input: RestoreArchivedSessionInput,
  ): Promise<CoreSession>;
  readonly prepareActiveDelete?: (sessionId: string) => readonly string[];
  readonly deleteActive?: (
    sessionId: string,
    roots: readonly string[],
  ) => Promise<DeletedSessionData>;
  prepareDelete?(sessionId: string): Promise<void>;
  delete(sessionId: string): Promise<DeletedSessionData>;
  get(sessionId: string): CoreSession | null;
  /** Replies up to `endedAt` (epoch ms) were seen in some client. */
  markSeen(sessionId: string, endedAt: number): Promise<void>;
  planMove(
    sessionId: string,
    change: SessionWorkspaceUpdate,
    leaveTo?: string,
  ): SessionWorkspaceMovePlan;
  commitMove(plan: SessionWorkspaceMovePlan): Promise<CoreSession>;
}

/** A workspace that can take over a moved session's queued prompts. */
export interface SessionQueueOwner {
  adoptSessionWorkspaceMove?(plan: SessionWorkspaceMovePlan): Promise<void>;
}

export interface SessionWorkspaceMoveDeps {
  readonly catalog: GlobalSessionCatalog;
  /** Canonical workspace scope; rejects missing or non-directory paths. */
  readonly resolveScope: (directory: string) => Promise<string>;
  readonly isDefaultDirectory: (directory: string) => boolean;
  /** Where chats without a workspace run; created when missing. */
  readonly defaultDirectory: () => Promise<string>;
  /** Makes a workspace that was never opened visible; hidden ones stay hidden. */
  readonly discoverWorkspace?: (directory: string) => Promise<unknown>;
  readonly loadQueueOwner: (
    directory: string,
  ) => Promise<SessionQueueOwner | undefined>;
}

export { DefaultDirectoryNotWorkspaceError } from "ohbaby-agent";

/**
 * A legacy Move validates only its destination. An explicit list validates
 * all retained directories, including the primary, before any write.
 */
export async function moveSessionWorkspace(
  deps: SessionWorkspaceMoveDeps,
  sessionId: string,
  requested: SessionWorkspaceUpdate,
): Promise<CoreSession> {
  const replace = typeof requested === "object" && requested !== null;
  const saved = deps.catalog.get(sessionId);
  const selected = saved?.workspaceDirectory
    ? [
        saved.workspaceDirectory,
        ...(saved.additionalWorkspaceDirectories ?? []),
      ]
    : [];
  const selection = await normalizeWorkspaceSelection(
    replace
      ? requested
      : { workspaceDirectory: requested, additionalWorkspaceDirectories: [] },
    async (directory) => {
      const resolved = await deps.resolveScope(directory);
      // A new alias is a choice; a saved real path must still name itself.
      if (
        relative(directory, resolved) !== "" &&
        selected.some((root) => relative(root, directory) === "")
      ) {
        throw new WorkspaceScopeError(
          "directory-unavailable",
          `Saved workspace now points to a different directory: ${directory}`,
        );
      }
      return resolved;
    },
    deps.isDefaultDirectory,
  );
  const primary = selection.workspaceDirectory;
  const change = replace ? selection : primary;
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = deps.catalog.get(sessionId);
    let leaveTo: string | undefined;
    if (primary === null && session) {
      const reachable = await deps.resolveScope(session.workingDirectory).then(
        (resolved) => relative(session.workingDirectory, resolved) === "",
        () => false,
      );
      if (!reachable) leaveTo = await deps.defaultDirectory();
      if (
        deps.catalog.get(sessionId)?.workingDirectory !==
        session.workingDirectory
      )
        continue;
    }
    const plan = deps.catalog.planMove(sessionId, change, leaveTo);
    if (
      primary !== null &&
      (!replace || primary !== session?.workspaceDirectory)
    ) {
      await deps.discoverWorkspace?.(primary);
    }
    try {
      if (!plan.needsQueueHandover) {
        return await deps.catalog.commitMove(plan);
      }
      const owner = await deps.loadQueueOwner(plan.queueRoot);
      if (!owner?.adoptSessionWorkspaceMove) {
        throw new Error("Workspace cannot take over queued prompts");
      }
      await owner.adoptSessionWorkspaceMove(plan);
      const moved = deps.catalog.get(sessionId);
      if (!moved) {
        throw new SessionWorkspaceMoveError(
          "SESSION_NOT_FOUND",
          `Session not found: ${sessionId}`,
        );
      }
      return moved;
    } catch (error) {
      if (
        !(
          error instanceof SessionWorkspaceMoveError &&
          error.code === "WORKSPACE_MOVE_STALE"
        )
      )
        throw error;
    }
  }
  throw new SessionWorkspaceMoveError(
    "WORKSPACE_MOVE_STALE",
    "The session changed while moving. Retry the workspace update.",
  );
}
