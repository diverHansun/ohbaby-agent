import { findSessionOwner } from "../paths/execution-directory.js";
import { isDefaultDirectory } from "../paths/default-directory.js";
import { sameSessionDirectory } from "../services/session/working-directory.js";
import type { Session } from "../services/session/types.js";

export type SessionConfigScope = "global" | "project";

/**
 * Returns the project directory whose project-level configuration an instance may load,
 * or `null` for the default (no-workspace) instance which must stay global-only.
 */
export function resolveInstanceConfigProjectDirectory(
  directory: string | null | undefined,
): string | null {
  if (!directory || isDefaultDirectory(directory)) {
    return null;
  }
  return directory;
}

type SessionScopeRecord = Pick<
  Session,
  "id" | "sideChat" | "parentId" | "isSubagent" | "workspaceDirectory"
>;

/**
 * Resolves the root session's configuration view within an instance whose project
 * configuration root is `instanceProjectDirectory` (`null` for the default instance).
 */
export async function resolveSessionConfigScope(input: {
  readonly instanceProjectDirectory: string | null;
  readonly sessionId?: string;
  readonly lookupSession?: (
    id: string,
  ) => Promise<SessionScopeRecord | undefined | null>;
  /** Scope used when no session record exists yet on a project instance. Defaults to "project". */
  readonly fallbackWhenMissing?: SessionConfigScope;
}): Promise<SessionConfigScope> {
  if (input.instanceProjectDirectory === null) {
    return "global";
  }
  if (!input.sessionId || !input.lookupSession) {
    return input.fallbackWhenMissing ?? "project";
  }
  const current = await input.lookupSession(input.sessionId);
  if (!current) {
    return input.fallbackWhenMissing ?? "project";
  }
  const owner = await findSessionOwner(current, input.lookupSession);
  return owner?.workspaceDirectory !== undefined &&
    sameSessionDirectory(
      owner.workspaceDirectory,
      input.instanceProjectDirectory,
    )
    ? "project"
    : "global";
}
