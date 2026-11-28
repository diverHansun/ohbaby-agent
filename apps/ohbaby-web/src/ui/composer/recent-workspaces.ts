import type { UiGlobalSession } from "ohbaby-sdk";
import type { WorkspaceScopeSummary } from "../../api/daemon/wire.js";

/**
 * The draft picker's order (05 WorkspacePicker): most recently used first.
 * A workspace was last used when its newest loaded chat changed, or when it
 * was last opened, whichever is later; ties keep the sidebar's order.
 */
export function recentWorkspaces(
  workspaces: readonly WorkspaceScopeSummary[],
  sessions: readonly Pick<
    UiGlobalSession,
    "updatedAt" | "workspaceDirectory"
  >[],
): WorkspaceScopeSummary[] {
  const latestChat = new Map<string, number>();
  for (const session of sessions) {
    const directory = session.workspaceDirectory;
    const at = Date.parse(session.updatedAt);
    if (directory === null || Number.isNaN(at)) continue;
    if (at > (latestChat.get(directory) ?? 0)) latestChat.set(directory, at);
  }
  const usedAt = (workspace: WorkspaceScopeSummary): number =>
    Math.max(latestChat.get(workspace.directory) ?? 0, workspace.lastOpenedAt);
  return [...workspaces].sort(
    (a, b) => usedAt(b) - usedAt(a) || a.position - b.position,
  );
}
