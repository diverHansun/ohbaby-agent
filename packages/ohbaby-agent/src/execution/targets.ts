import { pathFor, resolveToolPath } from "../utils/path-canonicalize.js";
import { randomUUID } from "node:crypto";
import {
  containsTrustedPath,
  type TrustedRoot,
} from "../sandbox/trusted-roots.js";
import { containsOrEqualPath } from "../sandbox/boundary.js";
import { isCanonicalDirectory } from "../sandbox/facts.js";
import { remoteScratchPath, ensureRemoteScratch } from "./remote/scratch.js";
import { remoteExecution } from "./remote/environment.js";
import type {
  ExecutionLease,
  ExecutionTarget,
  ToolExecutionEnvironment,
} from "./types.js";

// A directory grant spans many calls and transport leases. Re-adding the
// same workspace creates a different signal and invalidates old approvals.
const grantIds = new WeakMap<AbortSignal, string>();
function grantId(signal: AbortSignal): string {
  const id = grantIds.get(signal) ?? randomUUID();
  grantIds.set(signal, id);
  return id;
}

export class SshDisconnected extends Error {
  constructor() {
    super(
      "The user disconnected this SSH session. Ask them to resume it before using remote tools.",
    );
  }
}

export class NoSshWorkspace extends Error {
  constructor() {
    super(
      "No default SSH workspace is selected.\nSelect a workspace on the original device. The requested operation did not run.",
    );
  }
}

export function selectTarget(
  host: ToolExecutionEnvironment | undefined,
  params: Record<string, unknown>,
): ExecutionTarget | undefined {
  const targets = host?.targets;
  if (targets?.ssh?.().disconnected) throw new SshDisconnected();
  const explicit = Object.hasOwn(params, "workspace");
  const id = explicit ? params.workspace : targets?.defaultId;
  if (!explicit && id === undefined) {
    if (targets?.ssh) throw new NoSshWorkspace();
    return;
  }
  const available = targets?.list();
  if (targets?.ssh && !available?.length) throw new NoSshWorkspace();
  if (typeof id !== "string" || !id.trim())
    throw new Error("Expected a workspace ID");
  const selected = available?.filter((t) => t.id === id);
  if (
    selected?.length !== 1 ||
    selected[0].revoked.aborted ||
    !selected[0].fsId ||
    !selected[0].root
  )
    throw new Error("The requested workspace is unavailable.");
  // Snapshot identity even when a mutable workspace store updates its row in place.
  const grant = selected[0];
  return {
    ...grant,
    env: grant.env && { ...grant.env },
    acquire: grant.acquire?.bind(grant),
  };
}

export class TargetRevoked extends Error {
  constructor(
    message: string,
    readonly remoteWorkspace?: string,
  ) {
    super(message);
  }
}

/** Own the preparation reference separately from the tool and any background job. */
export class TargetBinding {
  private lease?: ExecutionLease;
  private preparing = true;
  private readonly watching = new AbortController();
  private readonly revoke = (): void => {
    if (this.preparing)
      this.controller.abort(
        new TargetRevoked(
          "Workspace " + this.target.id + " unavailable",
          this.target.fsId === "local" ? undefined : this.target.id,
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
      current.sessionOwnerId !== this.target.sessionOwnerId ||
      current.fsId !== fsId ||
      current.root !== root
    )
      throw new TargetRevoked("Workspace changed: " + id);
  };

  // Verification can use a fresh connection, but never a replacement grant.
  hasAccess(): boolean {
    try {
      this.checkAccess();
      return true;
    } catch {
      return false;
    }
  }

  async acquire(
    mode: boolean | "shell" | "inspect" | "write" = false,
  ): Promise<ToolExecutionEnvironment> {
    // Shell needs device metadata for planning, never a file-content grant.
    const readOnly = mode === true || mode === "inspect";
    const {
      host,
      target,
      controller: { signal },
    } = this;
    const { id, fsId, root, revoked } = target;
    this.checkAccess();
    signal.throwIfAborted();
    const local = fsId === "local";
    const directories = (): ExecutionTarget[] =>
      (host.targets?.list() ?? []).filter(
        (t) =>
          t.fsId === fsId &&
          t.sessionOwnerId === target.sessionOwnerId &&
          !t.revoked.aborted &&
          !t.disconnected?.aborted,
      );
    const watchWrites = mode === "write" || (!local && mode === "shell");
    const initial = watchWrites ? directories().map((t) => ({ ...t })) : [];
    const watched = new Set<string>();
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
    const workspaceGrant = grantId(revoked);
    const ownerId = target.sessionOwnerId;
    const scratch = lease && remoteScratchPath(lease.client.info, ownerId);
    const rootFor = (path: string): string =>
      scratch && containsOrEqualPath(scratch, path, fs.paths) ? scratch : root;
    let prepared: Promise<string> | undefined;
    const ensureScratch =
      lease && ownerId && scratch
        ? (): Promise<string> =>
            (prepared ??= ensureRemoteScratch(lease.client, ownerId, {
              check,
              revoked,
              signal,
            }))
        : undefined;
    const capabilities = lease
      ? remoteExecution(lease.client, {
          fsId,
          workspace: id,
          workspaceGrant,
          disconnected: target.disconnected,
          root,
          scratch,
          read: mode ? "metadata" : undefined,
          handoffShell:
            mode === "shell"
              ? (): void => {
                  this.handoff();
                }
              : undefined,
          rootFor,
          ensureScratch: mode === "inspect" ? undefined : ensureScratch,
          planningWrite: mode === "write",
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
      !(await isCanonicalDirectory(fs, root))
    )
      throw new Error("Expected a canonical workspace directory");
    check();
    // An explicit Shell output can use a sibling grant without making that
    // directory a trusted working directory or a file access root.
    const workspaces = (purpose?: "write"): { fsId: string; path: string }[] =>
      local || mode === "write" || (mode === "shell" && purpose === "write")
        ? directories().map((t) => ({ fsId, path: t.root }))
        : [{ fsId, path: root }];
    const trustedRoots = (): TrustedRoot[] => [
      ...(local
        ? (host.trustedRoots?.().filter((r) => r.kind !== "workspace") ?? [])
        : []),
      ...(scratch
        ? [{ kind: "session-scratch" as const, path: scratch, source: fsId }]
        : []),
      ...workspaces().map(({ path }) => ({ kind: "workspace" as const, path })),
    ];
    const contains = (path: string, original?: string): boolean =>
      containsTrustedPath(trustedRoots(), path, fs.paths) &&
      // Legacy requests resolved the original spelling under a single root.
      (local ||
        (containsOrEqualPath(rootFor(path), path, fs.paths) &&
          (original === undefined ||
            containsOrEqualPath(rootFor(original), path, fs.paths))));
    const checked = (path: string): string => {
      if (!contains(path)) throw new Error("Path escapes workspace " + id);
      return path;
    };
    const resolvePath = (path: string): string =>
      readOnly
        ? resolveToolPath(root, path, fs.paths)
        : checked(resolveToolPath(root, path, fs.paths));
    return {
      fs,
      process: capabilities.process,
      search: capabilities.search,
      bindWrite: mode === "write" ? capabilities.bindWrite : undefined,
      bindRead: readOnly ? capabilities.bindRead : undefined,
      prepareShellScratch:
        mode === "shell" && ensureScratch
          ? async (paths): Promise<void> => {
              if (paths.some((path) => rootFor(path) === scratch))
                await ensureScratch();
            }
          : undefined,
      retain: capabilities.retain?.bind(capabilities),
      workspaces,
      directoryGrants: (when) =>
        (when === "before-acquire" && mode === "write"
          ? initial
          : directories()
        ).map((t) => ({
          path: t.root,
          grant: grantId(t.revoked),
          revoked: t.revoked,
        })),
      watchWrite: watchWrites
        ? (path): void => {
            if (watched.has(path)) return;
            watched.add(path);
            const covering = initial.filter((t) =>
              containsOrEqualPath(t.root, path, fs.paths),
            );
            if (!covering.length) return;
            const recheck = (): void => {
              if (
                !covering.some(
                  (t) =>
                    !t.revoked.aborted &&
                    !t.disconnected?.aborted &&
                    directories().some(
                      (d) =>
                        d.revoked === t.revoked &&
                        d.root === t.root &&
                        d.id === t.id,
                    ),
                )
              )
                this.revoke();
            };
            for (const t of covering) {
              if (t.revoked === revoked) continue;
              t.revoked.addEventListener("abort", recheck, {
                signal: this.watching.signal,
              });
            }
            recheck();
            signal.throwIfAborted();
          }
        : undefined,
      workspace: id,
      deviceLabel: target.deviceLabel,
      workspaceGrant,
      outputRoot: host
        .trustedRoots?.()
        .find((r) => r.kind === "session-storage")?.path,
      disconnected: target.disconnected,
      // Resolve the live delta of this grant at each admission check. A
      // replacement directory must never supply values to an older lease.
      get commandEnv(): ExecutionTarget["env"] {
        if (local) return;
        const current = host.targets
          ?.list()
          .find((t) => t.id === id && t.revoked === revoked);
        if (!current) throw new TargetRevoked("Workspace changed: " + id);
        return Object.freeze({ ...current.env });
      },
      platform: lease?.client.info.platform,
      scopeKey: host.scopeKey,
      workdir: root,
      assertCurrent: check,
      containsTrustedPath: contains,
      trustedRoots,
      resolvePath,
      resolvePathForExisting: async (path) =>
        readOnly
          ? fs.realpath(resolvePath(path))
          : checked(await fs.realpath(resolvePath(path))),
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
    this.watching.abort();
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
