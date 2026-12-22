import { pathFor, resolveToolPath } from "../utils/path-canonicalize.js";
import { TrustedRootRegistry } from "../sandbox/trusted-roots.js";
import { remoteExecution } from "./remote/environment.js";
import type {
  ExecutionLease,
  ExecutionTarget,
  ToolExecutionEnvironment,
} from "./types.js";

export function selectTarget(
  host: ToolExecutionEnvironment | undefined,
  params: Record<string, unknown>,
): ExecutionTarget | undefined {
  const targets = host?.targets;
  const explicit = Object.hasOwn(params, "workspace");
  const id = explicit ? params.workspace : targets?.defaultId;
  if (!explicit && id === undefined) return;
  if (typeof id !== "string" || !id.trim())
    throw new Error("Expected a workspace ID");
  const selected = targets?.list().filter((t) => t.id === id);
  if (
    selected?.length !== 1 ||
    selected[0].revoked.aborted ||
    !selected[0].fsId ||
    !selected[0].root
  )
    throw new Error("Unavailable workspace " + id);
  // Snapshot identity even when a mutable workspace store updates its row in place.
  const grant = selected[0];
  return {
    ...grant,
    env: grant.env && { ...grant.env },
    acquire: grant.acquire?.bind(grant),
  };
}

export class TargetRevoked extends Error {}

/** Own the preparation reference separately from the tool and any background job. */
export class TargetBinding {
  private lease?: ExecutionLease;
  private preparing = true;
  private readonly revoke = (): void => {
    if (this.preparing)
      this.controller.abort(
        new TargetRevoked(
          "Workspace " +
            this.target.id +
            (this.target.fsId === "local"
              ? " unavailable"
              : " unavailable, not sent"),
        ),
      );
  };

  constructor(
    private readonly host: ToolExecutionEnvironment,
    private readonly target: ExecutionTarget,
    private readonly controller: AbortController,
  ) {
    target.disconnected?.addEventListener("abort", this.revoke, { once: true });
    target.revoked.addEventListener("abort", this.revoke, { once: true });
  }

  private readonly checkAccess = (): void => {
    this.host.assertCurrent?.();
    const { id, fsId, root, revoked } = this.target;
    const current = this.host.targets?.list().find((t) => t.id === id);
    if (
      revoked.aborted ||
      this.target.disconnected?.aborted ||
      current?.revoked !== revoked ||
      current.disconnected !== this.target.disconnected ||
      current.fsId !== fsId ||
      current.root !== root
    )
      throw new TargetRevoked("Workspace changed: " + id);
  };

  async acquire(): Promise<ToolExecutionEnvironment> {
    const {
      host,
      target,
      controller: { signal },
    } = this;
    const { id, fsId, root, revoked } = target;
    this.checkAccess();
    signal.throwIfAborted();
    const local = fsId === "local";
    if (local && host.fs.id !== fsId)
      throw new Error("Missing host filesystem");
    if (!local) {
      if (!target.acquire) throw new Error("Remote workspace offline: " + id);
      const lease = await target.acquire(signal, this.checkAccess);
      if (!this.preparing || signal.aborted) {
        await lease.release();
        throw new TargetRevoked("Workspace request cancelled");
      }
      this.lease = lease;
      lease.revoked.addEventListener("abort", this.revoke, { once: true });
    }
    const lease = this.lease;
    const check = (): void => {
      if (this.preparing) signal.throwIfAborted();
      this.checkAccess();
      if (lease?.revoked.aborted)
        throw new TargetRevoked("Disconnected workspace " + id);
      lease?.check();
    };
    check();
    const capabilities = lease
      ? remoteExecution(lease.client, {
          fsId,
          workspace: id,
          disconnected: target.disconnected,
          root,
          check,
          revoked: AbortSignal.any([
            revoked,
            lease.revoked,
            ...(target.disconnected ? [target.disconnected] : []),
          ]),
          retain: () => lease.retain(),
        })
      : host;
    const { fs } = capabilities;
    if (
      !pathFor(fs.paths).isAbsolute(root) ||
      pathFor(fs.paths).normalize(root) !== root ||
      (await fs.realpath(root)) !== root ||
      !(await fs.stat(root)).isDirectory()
    )
      throw new Error("Expected a canonical workspace directory");
    check();
    const roots = TrustedRootRegistry.create(root, fs);
    const checked = (path: string): string => {
      if (!roots.contains(path))
        throw new Error("Path escapes workspace " + id);
      return path;
    };
    const resolvePath = (path: string): string =>
      checked(resolveToolPath(root, path, fs.paths));
    return {
      fs,
      process: capabilities.process,
      search: capabilities.search,
      retain: capabilities.retain?.bind(capabilities),
      workspaces: local
        ? (): { fsId: string; path: string }[] =>
            host.targets
              ?.list()
              .filter((t) => t.fsId === "local" && !t.revoked.aborted)
              .map((t) => ({ fsId: t.fsId, path: t.root })) ?? []
        : capabilities.workspaces?.bind(capabilities),
      workspace: id,
      outputRoot: host
        .trustedRoots?.()
        .find((r) => r.kind === "session-storage")?.path,
      disconnected: target.disconnected,
      commandEnv: local ? undefined : Object.freeze({ ...target.env }),
      platform: lease?.client.info.platform,
      scopeKey: host.scopeKey,
      workdir: root,
      assertCurrent: check,
      containsTrustedPath: (path) => roots.contains(path),
      trustedRoots: () => [
        ...roots.snapshot(),
        ...(local
          ? (host.trustedRoots?.().filter((r) => r.kind !== "workspace") ?? [])
          : []),
      ],
      resolvePath,
      resolvePathForExisting: async (path) =>
        checked(await fs.realpath(resolvePath(path))),
      resolvePathForWrite: async (path) =>
        checked(await fs.targetPath(resolvePath(path))),
      resolveCommandContext: (options) =>
        local
          ? { ...host.resolveCommandContext(options), cwd: root }
          : { cwd: root, kind: fsId },
    };
  }

  handoff(): void {
    this.preparing = false;
    this.target.disconnected?.removeEventListener("abort", this.revoke);
    this.target.revoked.removeEventListener("abort", this.revoke);
    this.lease?.revoked.removeEventListener("abort", this.revoke);
  }

  async release(): Promise<void> {
    this.handoff();
    const lease = this.lease;
    this.lease = undefined;
    await lease?.release();
  }
}
