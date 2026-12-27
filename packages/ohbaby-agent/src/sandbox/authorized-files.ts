import { containsOrEqualPath } from "./boundary.js";
import { isLinuxSystemPath } from "../execution/snapshot.js";
import type {
  ReadTarget,
  FileWriteScope,
  RemoteWriteProgress,
  ToolExecutionEnvironment,
} from "../execution/types.js";
import { pathKey, resolveToolPath } from "../utils/path-canonicalize.js";
import {
  inspectBoundary,
  authorizationDependencies,
  coveringRoots,
  recheckBoundary,
  assertSupportedTargets,
  type BoundaryFacts,
  type BoundaryReview,
} from "./facts.js";
import { isInsideSessionToolResults } from "./trusted-roots.js";
import {
  verifiedToolResultsRoot,
  createToolResultsReadEnvironment,
} from "./tool-results-read.js";

export type FileAccessKind = "read" | "write" | "tree" | "search";

export interface FileAccess {
  readonly facts: BoundaryFacts;
  readonly write?: {
    readonly progress: RemoteWriteProgress;
    grants: BoundaryFacts["grants"];
    scope: FileWriteScope;
  };
  readonly accessIdentity: string;
  readonly toolResultsRootDir?: string;
  readonly singleFileSearch: boolean;
  readonly directory: boolean;
  readonly expandedSearch: boolean;
  readonly useCanonicalPath: boolean;
}

export function isToolResultsRead(file?: FileAccess): boolean {
  return !!file?.toolResultsRootDir;
}

export function captureWriteGrants(
  env: ToolExecutionEnvironment,
  when: "before-acquire" | "current" = "before-acquire",
): ReadonlyMap<string, string> {
  const dirs =
    env.directoryGrants?.(when === "before-acquire" ? when : undefined) ??
    env.workspaces?.().filter((w) => w.fsId === env.fs.id) ??
    [];
  return new Map(
    dirs.map((w) => [pathKey(w.path, env.fs.paths), w.grant ?? "initial"]),
  );
}

// A new nested selection does not revoke the grant already used for this file.
function retained(
  env: ToolExecutionEnvironment,
  grants: BoundaryFacts["grants"],
): boolean {
  const current = captureWriteGrants(env, "current");
  return !!grants && grants.every(([dir, id]) => current.get(dir) === id);
}

export async function inspectFileAccess(
  env: ToolExecutionEnvironment,
  original: string,
  kind: FileAccessKind,
  canReadToolResults: boolean,
  previous?: FileAccess,
  startingGrants?: ReadonlyMap<string, string>,
): Promise<FileAccess | undefined> {
  const initial =
    kind === "write" ? (startingGrants ?? captureWriteGrants(env)) : undefined;
  const facts = await inspectBoundary(env, [
    { original, operation: kind === "tree" ? "search" : kind },
  ]);
  assertSupportedTargets(facts);
  const op = facts.operations[0];
  // Do not ask about a target that already moved while collecting metadata.
  if ((await env.fs.targetPath(op.lexical)) !== op.realpath) return undefined;
  if (initial) {
    const current = captureWriteGrants(env, "current");
    const paths = env.fs.paths;
    const origin = pathKey(env.workdir, paths);
    if (
      (initial.has(origin) && initial.get(origin) !== current.get(origin)) ||
      facts.grants?.some(
        ([dir, id]) => initial.has(dir) && initial.get(dir) !== id,
      )
    )
      throw new Error("File write authorization changed.");
    for (const path of [env.workdir, op.realpath]) {
      const candidates = [...initial.keys()].filter((dir) =>
        containsOrEqualPath(dir, path, paths),
      );
      if (
        candidates.length &&
        !candidates.some((key) => initial.get(key) === current.get(key))
      )
        throw new Error("File write authorization changed.");
    }
    if (
      isLinuxSystemPath(
        env.platform ?? (env.fs.id === "local" ? process.platform : ""),
        op.realpath,
      )
    )
      throw new Error(
        "Cannot modify Linux system files. Snapshots have no stable version.",
      );
    env.watchWrite?.(op.realpath);
  }
  const toolResultsRootDir =
    canReadToolResults &&
    original !== "." &&
    isInsideSessionToolResults(env.trustedRoots?.() ?? [], op.lexical)
      ? await verifiedToolResultsRoot(env, op.lexical)
      : undefined;
  const singleFileSearch = kind === "search" && op.type !== "directory";
  // A retry must not silently widen the original file request to a subtree.
  const expandedSearch =
    kind === "search" &&
    !singleFileSearch &&
    !!previous &&
    (previous.singleFileSearch || previous.expandedSearch);
  let write: FileAccess["write"];
  if (initial) {
    write = {
      progress: {},
      grants: facts.grants,
      scope: {
        sent: false,
        get targetRevoked(): AbortSignal | undefined {
          return env
            .directoryGrants?.()
            .find(
              (d) =>
                d.grant !== env.workspaceGrant &&
                write?.grants?.some(([, id]) => id === d.grant),
            )?.revoked;
        },
        path: op.realpath,
        version: op.version,
        missingParents: op.missingParents,
        parent:
          op.crossRoot && op.parent
            ? {
                path: op.parent.path,
                identity: {
                  dev: op.parent.identity[0],
                  ino: op.parent.identity[1],
                },
              }
            : undefined,
        assertCurrent: (): void => {
          env.assertCurrent?.();
          if (!write || retained(env, write.grants)) return;
          // Before the first mutation only, a still-selected outer root can
          // cover a removed nested grant. Never change the starting grant.
          const current = authorizationDependencies(env, [op.realpath]);
          const origin = pathKey(env.workdir, env.fs.paths);
          if (
            write.scope.sent ||
            !op.roots.length ||
            !coveringRoots(env, op.realpath, "write").length ||
            new Map(facts.grants).get(origin) !==
              new Map(current).get(origin) ||
            !current.every(([key, id]) => initial.get(key) === id)
          )
            throw new Error("File write authorization changed.");
          write.grants = current;
        },
      },
    };
  }
  return {
    facts,
    write,
    accessIdentity: op.realpath,
    toolResultsRootDir,
    singleFileSearch,
    directory: kind === "tree" || (kind === "search" && !singleFileSearch),
    expandedSearch,
    useCanonicalPath: !toolResultsRootDir && !op.roots.length,
  };
}

export async function reviewFileAccess(
  env: ToolExecutionEnvironment,
  access: FileAccess,
): Promise<BoundaryReview> {
  const { facts, write } = access;
  const review = await recheckBoundary(env, facts);
  assertSupportedTargets(review.current);
  if (write) {
    const before = facts.operations[0],
      now = review.current.operations[0];
    const parent = write.scope.parent;
    let identity = now.parent?.identity;
    if (parent && now.parent?.path !== parent.path) {
      // A local sibling can fill a deeper layer. Verify our own directory
      // at its original path. Remote writes must advance by receipt only.
      const dir =
        env.fs.id === "local"
          ? await env.fs.stat(parent.path, { noFollow: true })
          : undefined;
      identity = dir?.isDirectory()
        ? [dir.version[0], dir.version[1]]
        : undefined;
    }
    if (
      review.changed.length ||
      JSON.stringify(before.version) !== JSON.stringify(now.version) ||
      (parent &&
        (identity?.[0] !== parent.identity.dev ||
          identity[1] !== parent.identity.ino))
    )
      throw new Error(
        "File write target or approved version changed since the last check. Read it again before modifying it.",
      );
    if (review.grantsChanged) {
      write.scope.assertCurrent();
      return { ...review, grantsChanged: false };
    }
  }
  const root = access.toolResultsRootDir;
  if (
    root &&
    (!review.valid ||
      (await verifiedToolResultsRoot(
        env,
        access.facts.operations[0].lexical,
      )) !== root)
  )
    throw new Error("Approved read target changed");
  return review;
}

// Local rg takes a directory name. Reject a replaced root before publishing
// its results. The remote adapter additionally pins an opened directory.
function localDirectory(
  env: ToolExecutionEnvironment,
  target: ReadTarget,
): Pick<ToolExecutionEnvironment, "fs" | "search"> {
  async function verify(path: string): Promise<string> {
    env.assertCurrent?.();
    if (path !== target.path) throw new Error("Unapproved directory");
    if (target.kind !== "directory")
      throw new Error("The approved path is not a directory.");
    const info = await env.fs.stat(path, { noFollow: true });
    if (
      !info.isDirectory() ||
      info.version[0] !== target.identity.dev ||
      info.version[1] !== target.identity.ino
    )
      throw new Error("Approved directory changed");
    return info.version[4];
  }
  async function run<T>(path: string, action: () => Promise<T>): Promise<T> {
    // Renaming a directory away and back can preserve its inode but change
    // ctime. This supplements the identity check, not a pinned traversal.
    const changedAt = await verify(path);
    const value = await action();
    if ((await verify(path)) !== changedAt)
      throw new Error(
        "The directory changed during the scan. Retry the operation.",
      );
    return value;
  }
  return {
    fs: {
      ...env.fs,
      readdir: (path, limit) => run(path, () => env.fs.readdir(path, limit)),
    },
    search: {
      ...env.search,
      glob: (input) => run(input.cwd, () => env.search.glob(input)),
      grep: (input) => run(input.target, () => env.search.grep(input)),
    },
  };
}

export function authorizedFiles(
  env: ToolExecutionEnvironment,
  access: FileAccess,
  allowSensitive: boolean,
): ToolExecutionEnvironment {
  if (access.toolResultsRootDir)
    return createToolResultsReadEnvironment(env, access.toolResultsRootDir);
  const op = access.facts.operations[0];
  const { fs } = env;
  const check = (path: string): string => {
    if (
      fs.id !== op.fsId ||
      pathKey(path, fs.paths) !== pathKey(op.realpath, fs.paths)
    )
      throw new Error("Target not approved or changed outside approved scope");
    return op.realpath;
  };
  const resolve = (p: string): string =>
    resolveToolPath(env.workdir, p, fs.paths);
  // Declaring locks and running after the locked review need no second lookup
  // of a plain remote target. The review itself always queries the request.
  // Links, other spellings, missing parents and system files do not qualify.
  const settled =
    fs.id !== "local" &&
    (!(access.directory || access.singleFileSearch) ||
      fs.verifiesSearchIdentity) &&
    op.lexical === op.realpath &&
    !op.missingParents.length &&
    (op.type === "file" ||
      (op.type === "directory" && access.directory) ||
      (op.type === "missing" && op.operation === "write")) &&
    !isLinuxSystemPath(env.platform ?? "", op.realpath);
  const known = (p: string): string | undefined => {
    if (!settled || resolve(p) !== op.realpath) return undefined;
    if (access.write) access.write.scope.assertCurrent();
    else env.assertCurrent?.();
    return check(op.realpath);
  };
  const approvedRead: ReadTarget | undefined =
    op.operation !== "write" &&
    op.identity &&
    (op.type === "file" || op.type === "directory")
      ? {
          path: op.realpath,
          kind: op.type,
          identity: { dev: op.identity[0], ino: op.identity[1] },
          external:
            !env.containsTrustedPath?.(op.lexical) ||
            !env.containsTrustedPath(op.realpath, op.lexical),
          settled,
        }
      : undefined;
  return {
    ...env,
    bindRead: undefined,
    bindWrite: undefined,
    watchWrite: undefined,
    approvedRead,
    ...(approvedRead &&
      (fs.id === "local" && access.directory
        ? localDirectory(env, approvedRead)
        : env.bindRead?.(approvedRead))),
    ...(access.write
      ? {
          fs: env.bindWrite?.(access.write.scope) ?? fs,
          assertCurrent: access.write.scope.assertCurrent,
          approvedWrite: {
            progress: access.write.progress,
            scope: access.write.scope,
            check: async (): Promise<void> => {
              await reviewFileAccess(env, access);
              access.write?.scope.assertCurrent();
            },
          },
        }
      : {}),
    ...(op.operation === "search"
      ? {
          searchScope: {
            fsId: op.fsId,
            root: op.realpath,
            exclude: [],
            allowSensitive,
          },
        }
      : {}),
    resolvePath: (p) => check(resolve(p)),
    resolvePathForExisting: async (p, options): Promise<string> => {
      const path =
        (options?.fresh || op.type === "missing" ? undefined : known(p)) ??
        check(await fs.realpath(resolve(p)));
      if (
        op.type === "missing" &&
        (op.operation === "read" || op.operation === "write")
      )
        throw new Error(
          "Target appeared after approval. Check the path again.",
        );
      return path;
    },
    async resolvePathForWrite(p): Promise<string> {
      if (op.operation !== "write") throw new Error("Read-only authorization");
      return known(p) ?? check(await fs.targetPath(resolve(p)));
    },
  };
}
