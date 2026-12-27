import { verifyWorkdir } from "../../execution/workdir.js";
import { localPathQueries } from "../../utils/path-canonicalize.js";
import {
  normalizeSessionDirectory,
  sessionTargetWorkingDirectory,
} from "../../services/session/working-directory.js";
import {
  resolveExecutionDirectory,
  resolveSessionOwnerId,
  sessionExecutionTarget,
} from "../../paths/execution-directory.js";
import type { Session } from "../../services/session/types.js";
import type {
  ExecutionTargets,
  ExecutionLease,
  ExecutionTarget,
  ToolExecutionEnvironment,
} from "../../execution/types.js";
import { remoteScratchPath } from "../../execution/remote/scratch.js";
import { connections } from "../../execution/ssh/index.js";
import {
  remoteFsId,
  remoteTargetLabel,
  type RemoteSessionWorkspace,
} from "../../services/session/remote-binding.js";

type WorkspaceSession = Pick<
  Session,
  | "id"
  | "sideChat"
  | "parentId"
  | "isSubagent"
  | "workingDirectory"
  | "pendingWorkingDirectory"
  | "workspaceGrantIds"
  | "workspaceDirectory"
  | "remoteWorkspace"
  | "additionalWorkspaceDirectories"
>;

interface SessionWorkspaces {
  readonly bindTargets: (
    sessionId: string,
  ) => Promise<ExecutionTargets | undefined>;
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

// Share cancellation only within the same root, even when another root uses
// the same pooled SSH connection. These signals also scope remembered approvals.
interface Grants {
  readonly version: number;
  readonly disconnect: AbortController;
  readonly directories: Map<string, AbortController>;
}
const grants = new Map<string, Grants>();

/** Called after a binding commit and when a fresh read sees another process's commit. */
export function invalidateSessionTargets(
  ownerId: string,
  current?: RemoteSessionWorkspace,
): void {
  const active = grants.get(ownerId);
  if (!active) return;
  if (
    !current ||
    current.disconnected ||
    current.accessVersion !== active.version
  ) {
    grants.delete(ownerId);
    active.disconnect.abort();
    for (const controller of active.directories.values()) controller.abort();
    return;
  }
  for (const [id, controller] of active.directories) {
    if (!current.directories.some((directory) => id === directory.id)) {
      active.directories.delete(id);
      controller.abort();
    }
  }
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
    async bindTargets(sessionId): Promise<ExecutionTargets | undefined> {
      const ownerId = await ownerOf(sessionId);
      const initial = readOwner(ownerId).remoteWorkspace;
      if (!initial) return;
      const fsId = remoteFsId(initial.target.expectedIdentity);
      // The default ID is pinned for this turn. Acquisition and each dispatch
      // still check the current directory grants, including cross-process changes.
      function current(): RemoteSessionWorkspace {
        const workspace = readOwner(ownerId).remoteWorkspace;
        invalidateSessionTargets(ownerId, workspace);
        if (
          !workspace ||
          remoteFsId(workspace.target.expectedIdentity) !== fsId
        )
          throw new Error("SSH workspace identity changed");
        return workspace;
      }
      let observed: ExecutionLease["client"]["info"] | undefined;
      return {
        defaultId: initial.directories[0]?.id,
        ssh: (): ReturnType<NonNullable<ExecutionTargets["ssh"]>> => {
          const workspace = current();
          const info =
            !workspace.disconnected &&
            (connections.peekInfo(workspace.target) ?? observed);
          return {
            disconnected: workspace.disconnected,
            ...(info
              ? {
                  platform: info.platform,
                  shellPath: info.shellPath,
                  scratch: remoteScratchPath(info, ownerId),
                }
              : {}),
          };
        },
        list(): readonly ExecutionTarget[] {
          const workspace = current();
          if (workspace.disconnected || !workspace.directories.length)
            return [];
          let active = grants.get(ownerId);
          if (!active) {
            active = {
              version: workspace.accessVersion,
              disconnect: new AbortController(),
              directories: new Map(),
            };
            grants.set(ownerId, active);
          }
          return workspace.directories.map(({ id, path }) => {
            const grant = active.directories.get(id) ?? new AbortController();
            active.directories.set(id, grant);
            return {
              id,
              sessionOwnerId: ownerId,
              fsId,
              deviceLabel: remoteTargetLabel(workspace.target),
              root: path,
              revoked: grant.signal,
              disconnected: active.disconnect.signal,
              async acquire(signal, check): Promise<ExecutionLease> {
                const lease = await connections.acquire(
                  workspace.target,
                  signal,
                  check,
                );
                observed = lease.client.info;
                return lease;
              },
            };
          });
        },
      };
    },
    // A retained execution directory after Move(null) does not grant write access.
    forRewind: async (sessionId: string): Promise<readonly string[]> => {
      const owner = readOwner(sessionId);
      if (owner.remoteWorkspace) return [];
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
        const owner = readOwner(ownerId);
        if (owner.remoteWorkspace) return [];
        const paths = selected(owner);
        return (scratch ? [...paths, scratch] : paths).map((path) => ({
          fsId: "local",
          path,
          ...(owner.workspaceGrantIds && {
            grant: owner.workspaceGrantIds[normalizeSessionDirectory(path)],
          }),
        }));
      };
    },
  };
}
