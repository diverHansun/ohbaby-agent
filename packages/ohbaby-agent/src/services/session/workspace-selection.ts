import { isDefaultDirectory } from "../../paths/default-directory.js";
import type { Session } from "./types.js";
import { isSessionDirectoryCaseInsensitivePlatform } from "./working-directory.js";

export interface WorkspaceSelection {
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories: readonly string[];
}

/** An explicit list replaces the selection. Legacy Move sends only a directory or null. */
export type SessionWorkspaceUpdate = WorkspaceSelection | string | null;

export class DefaultDirectoryNotWorkspaceError extends Error {
  readonly code = "DEFAULT_DIRECTORY_NOT_WORKSPACE";

  constructor(directory: string) {
    super(`The default directory cannot be used as a workspace: ${directory}`);
    this.name = "DefaultDirectoryNotWorkspaceError";
  }
}

// Inputs are already real paths. A backslash can be a literal POSIX filename character.
function workspaceKey(directory: string): string {
  return isSessionDirectoryCaseInsensitivePlatform()
    ? directory.toLowerCase()
    : directory;
}

function assertHasPrimary(selection: WorkspaceSelection): void {
  if (
    selection.workspaceDirectory === null &&
    selection.additionalWorkspaceDirectories.length
  ) {
    throw Object.assign(
      new Error("Additional directories require a primary workspace"),
      { code: "INVALID_DIRECTORY" },
    );
  }
}

export async function normalizeWorkspaceSelection(
  selection: WorkspaceSelection,
  resolveScope: (directory: string) => Promise<string>,
  isDefaultDirectory: (directory: string) => boolean,
): Promise<WorkspaceSelection> {
  assertHasPrimary(selection);
  if (selection.workspaceDirectory === null) return selection;

  async function resolve(directory: string): Promise<string> {
    const canonical = await resolveScope(directory);
    if (isDefaultDirectory(canonical))
      throw new DefaultDirectoryNotWorkspaceError(canonical);
    return canonical;
  }

  const workspaceDirectory = await resolve(selection.workspaceDirectory);
  const seen = new Set([workspaceKey(workspaceDirectory)]);
  const additionalWorkspaceDirectories: string[] = [];
  for (const directory of selection.additionalWorkspaceDirectories) {
    const canonical = await resolve(directory);
    const key = workspaceKey(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    additionalWorkspaceDirectories.push(canonical);
  }
  return { workspaceDirectory, additionalWorkspaceDirectories };
}

/** Recompute a legacy Move against the row observed in this write transaction. */
export function resolveWorkspaceSelection(
  session: Pick<
    Session,
    "workspaceDirectory" | "additionalWorkspaceDirectories"
  >,
  change: SessionWorkspaceUpdate,
): WorkspaceSelection {
  if (change === null)
    return { workspaceDirectory: null, additionalWorkspaceDirectories: [] };
  if (typeof change !== "string") {
    assertHasPrimary(change);
    return change;
  }
  const {
    workspaceDirectory: primary,
    additionalWorkspaceDirectories: additional = [],
  } = session;
  const target = workspaceKey(change);
  const retained = additional.filter(
    (directory) => workspaceKey(directory) !== target,
  );
  return {
    workspaceDirectory: change,
    additionalWorkspaceDirectories:
      primary && retained.length !== additional.length
        ? [primary, ...retained]
        : retained,
  };
}

export function samePrimary(
  left: string | null,
  right: string | null,
): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      workspaceKey(left) === workspaceKey(right))
  );
}

/** Never reuse a moved or detached session just because its last CWD matches. */
export function matchesInitialWorkspaces(
  session: {
    readonly workingDirectory?: string;
    readonly pendingWorkingDirectory?: string;
    readonly workspaceDirectory?: string | null;
    readonly additionalWorkspaceDirectories?: readonly string[];
  },
  directory: string,
  additional: readonly string[] = [],
): boolean {
  if (
    !session.workingDirectory ||
    workspaceKey(session.workingDirectory) !== workspaceKey(directory) ||
    (session.pendingWorkingDirectory !== undefined &&
      workspaceKey(session.pendingWorkingDirectory) !== workspaceKey(directory))
  )
    return false;
  const expected = isDefaultDirectory(directory) ? null : directory;
  // Only legacy, UI-only snapshots lack an explicit binding. Persisted roots
  // use undefined for detached sessions, whose former CWD grants no access.
  const primary =
    session.workspaceDirectory === undefined && "messages" in session
      ? expected
      : (session.workspaceDirectory ?? null);
  if (!samePrimary(primary, expected)) return false;
  const actual = session.additionalWorkspaceDirectories ?? [];
  if (actual.length !== additional.length) return false;
  const selected = new Set(actual.map(workspaceKey));
  return additional.every((entry) => selected.has(workspaceKey(entry)));
}
