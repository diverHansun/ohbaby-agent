import { verifyWorkdir } from "../../execution/workdir.js";
import { localPathQueries } from "../../utils/path-canonicalize.js";
import { sessionTargetWorkingDirectory } from "../../services/session/working-directory.js";
import {
  resolveExecutionDirectory,
  resolveSessionOwnerId,
  sessionExecutionTarget,
} from "../../paths/execution-directory.js";
import type { Session } from "../../services/session/types.js";
import type { ToolExecutionEnvironment } from "../../execution/types.js";

type WorkspaceSession = Pick<
  Session,
  | "id"
  | "sideChat"
  | "parentId"
  | "isSubagent"
  | "workingDirectory"
  | "pendingWorkingDirectory"
  | "workspaceDirectory"
  | "additionalWorkspaceDirectories"
>;

interface SessionWorkspaces {
  readonly forRewind: (sessionId: string) => Promise<readonly string[]>;
  readonly forReminder: (
    sessionId: string,
    ownerId?: string,
  ) => Promise<readonly string[]>;
  readonly bind: (
    sessionId: string,
    scratch?: string,
  ) => Promise<NonNullable<ToolExecutionEnvironment["workspaces"]>>;
}

/** Resolve ancestry once per run; never freeze directory grants in a run snapshot. */
export function createSessionWorkspaces(
  read: (id: string) => WorkspaceSession | null,
): SessionWorkspaces {
  async function ownerOf(id: string): Promise<string> {
    const session = read(id);
    if (!session) throw new Error("Workspace session not found");
    return resolveSessionOwnerId(session, (parent) =>
      Promise.resolve(read(parent)),
    );
  }

  function readOwner(ownerId: string): WorkspaceSession {
    const owner = read(ownerId);
    if (!owner) throw new Error("Workspace owner not found");
    return owner;
  }

  function selected(owner: WorkspaceSession): readonly string[] {
    return owner.workspaceDirectory
      ? [
          owner.workspaceDirectory,
          ...(owner.additionalWorkspaceDirectories ?? []),
        ]
      : [];
  }

  return {
    // A retained execution directory after Move(null) does not grant write access.
    forRewind: async (sessionId: string): Promise<readonly string[]> => {
      const owner = readOwner(sessionId);
      const target = sessionExecutionTarget(
        owner.id,
        sessionTargetWorkingDirectory(owner),
        owner.workspaceDirectory,
      );
      return target.useScratch
        ? [
            await verifyWorkdir(
              resolveExecutionDirectory(target),
              localPathQueries,
            ),
          ]
        : selected(owner);
    },
    forReminder: async (
      sessionId: string,
      ownerId?: string,
    ): Promise<readonly string[]> => {
      return selected(readOwner(ownerId ?? (await ownerOf(sessionId))));
    },
    bind: async (
      sessionId: string,
      scratch?: string,
    ): Promise<NonNullable<ToolExecutionEnvironment["workspaces"]>> => {
      const ownerId = await ownerOf(sessionId);
      return () => {
        const paths = selected(readOwner(ownerId));
        return (scratch ? [...paths, scratch] : paths).map((path) => ({
          fsId: "local",
          path,
        }));
      };
    },
  };
}
