import { resolveSessionOwnerId } from "../../paths/execution-directory.js";
import type { Session } from "../../services/session/types.js";
import type { ToolExecutionEnvironment } from "../../execution/types.js";

type WorkspaceSession = Pick<
  Session,
  | "id"
  | "sideChat"
  | "parentId"
  | "isSubagent"
  | "workspaceDirectory"
  | "additionalWorkspaceDirectories"
>;

/** Resolve ancestry once per run; never freeze directory grants in a run snapshot. */
export function createSessionWorkspaces(
  read: (id: string) => WorkspaceSession | null,
) {
  async function ownerOf(id: string): Promise<string> {
    const session = read(id);
    if (!session) throw new Error("Workspace session not found");
    return resolveSessionOwnerId(session, (parent) =>
      Promise.resolve(read(parent)),
    );
  }

  function selected(ownerId: string): readonly string[] {
    const owner = read(ownerId);
    if (!owner) throw new Error("Workspace owner not found");
    return owner.workspaceDirectory
      ? [
          owner.workspaceDirectory,
          ...(owner.additionalWorkspaceDirectories ?? []),
        ]
      : [];
  }

  return {
    selected,
    forReminder: async (
      sessionId: string,
      ownerId?: string,
    ): Promise<readonly string[]> => {
      return selected(ownerId ?? (await ownerOf(sessionId)));
    },
    bind: async (
      sessionId: string,
      scratch?: string,
    ): Promise<NonNullable<ToolExecutionEnvironment["workspaces"]>> => {
      const ownerId = await ownerOf(sessionId);
      return () => {
        const paths = selected(ownerId);
        return (scratch ? [...paths, scratch] : paths).map((path) => ({
          fsId: "local",
          path,
        }));
      };
    },
  };
}
