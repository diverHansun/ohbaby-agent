import type {
  ReadTarget,
  ToolExecutionEnvironment,
} from "../execution/types.js";
import { pathKey, resolveToolPath } from "../utils/path-canonicalize.js";
import {
  inspectBoundary,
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

export async function inspectFileAccess(
  env: ToolExecutionEnvironment,
  original: string,
  kind: FileAccessKind,
  canReadToolResults: boolean,
  previous?: FileAccess,
): Promise<FileAccess | undefined> {
  const facts = await inspectBoundary(env, [
    { original, operation: kind === "tree" ? "search" : kind },
  ]);
  assertSupportedTargets(facts);
  const op = facts.operations[0];
  // Do not ask about a target that already moved while collecting metadata.
  if ((await env.fs.targetPath(op.lexical)) !== op.realpath) return undefined;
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
  return {
    facts,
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
  const review = await recheckBoundary(env, access.facts);
  assertSupportedTargets(review.current);
  if (
    env.workspace &&
    env.fs.id !== "local" &&
    access.facts.operations[0].operation === "write" &&
    (!review.valid ||
      JSON.stringify(access.facts.operations[0].version) !==
        JSON.stringify(review.current.operations[0].version))
  )
    throw new Error(
      "Remote write target or approved version changed. Read it again before modifying it.",
    );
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
        }
      : undefined;
  return {
    ...env,
    bindRead: undefined,
    approvedRead,
    ...(approvedRead &&
      (fs.id === "local" && access.directory
        ? localDirectory(env, approvedRead)
        : env.bindRead?.(approvedRead))),
    ...(op.operation === "write" && env.workspace && fs.id !== "local"
      ? {
          approvedWrite: {
            progress: {},
            version: op.version,
            missingParents: op.missingParents,
            check: async (): Promise<void> => {
              await reviewFileAccess(env, access);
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
    resolvePathForExisting: async (p) => check(await fs.realpath(resolve(p))),
    async resolvePathForWrite(p): Promise<string> {
      if (op.operation !== "write") throw new Error("Read-only authorization");
      return check(await fs.targetPath(resolve(p)));
    },
  };
}
