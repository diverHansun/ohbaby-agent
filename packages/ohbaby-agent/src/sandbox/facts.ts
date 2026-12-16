import type {
  ToolExecutionEnvironment,
  FileInfo,
  FileVersion,
} from "../execution/types.js";
import {
  pathFor,
  pathKey,
  resolveToolPath,
} from "../utils/path-canonicalize.js";
import { containsOrEqualPath } from "./boundary.js";
import {
  classifyResources,
  sensitiveResources,
  type SensitiveHit,
} from "./denylist.js";
import { isSessionSystemPath, type TrustedRoot } from "./trusted-roots.js";
import type { GitTarget } from "./git.js";
import type { PreflightResult } from "./types.js";
import type { SearchScope } from "./search.js";

export interface OperationInput {
  readonly operation: "read" | "write" | "execute" | "search" | "delete";
  readonly original: string;
  readonly cwd?: string;
  readonly literal?: boolean;
}
export interface OperationFact extends OperationInput {
  readonly fsId: string;
  readonly cwd: string;
  readonly lexical: string;
  readonly realpath: string;
  readonly type: "file" | "directory" | "missing" | "other";
  readonly version?: FileVersion;
  readonly identity?: readonly [string, string];
  readonly parent?: { path: string; identity: readonly [string, string] };
  readonly missingParents: readonly string[];
  readonly roots: readonly TrustedRoot[];
  readonly sensitive: readonly SensitiveHit[];
  readonly restrictions: readonly ("unsupported-type" | "missing-identity")[];
}
const binding = Symbol("execution environment");
export interface BoundaryFacts {
  readonly [binding]: ToolExecutionEnvironment;
  readonly fsId: string;
  readonly cwd: string;
  readonly scopeKey?: string;
  readonly operations: readonly OperationFact[];
  readonly git: readonly GitTarget[];
  readonly incompleteReasons: readonly string[];
  readonly complete: boolean;
}
export interface ExecutionScope {
  readonly callId: string;
  readonly sessionId: string;
  readonly facts: BoundaryFacts;
  readonly search?: SearchScope;
}
export interface BoundaryReview {
  readonly current: BoundaryFacts;
  readonly changed: readonly number[];
  readonly gitChanged: boolean;
  readonly coverageChanged: readonly number[];
  readonly valid: boolean;
}
export function currentRoots(
  environment: ToolExecutionEnvironment,
): readonly TrustedRoot[] {
  const roots = environment.trustedRoots?.() ?? [];
  const selected = environment.workspaces?.();
  const workspace =
    selected === undefined
      ? roots.some((r) => r.kind === "workspace")
        ? []
        : [{ kind: "workspace" as const, path: environment.workdir }]
      : selected
          .filter((r) => r.fsId === environment.fs.id)
          .map(({ path }) => ({ kind: "workspace" as const, path }));
  return [
    ...(selected === undefined
      ? roots
      : roots.filter((r) => r.kind !== "workspace")),
    ...workspace,
  ].filter(
    (root) =>
      environment.fs.id === "local" ||
      !["sessions", "session-storage", "session-scratch"].includes(root.kind),
  );
}
export function coveringRoots(
  env: ToolExecutionEnvironment,
  path: string,
  operation: OperationInput["operation"],
): TrustedRoot[] {
  const roots = currentRoots(env);
  if (isSessionSystemPath(roots, path)) return [];
  return roots.filter(
    (root) =>
      root.kind !== "sessions" &&
      root.kind !== "session-storage" &&
      (!(operation === "write" || operation === "delete") ||
        root.kind !== "active-skill") &&
      containsOrEqualPath(root.path, path, env.fs.paths),
  );
}
async function stat(
  env: ToolExecutionEnvironment,
  path: string,
): Promise<FileInfo | undefined> {
  try {
    return await env.fs.stat(path, { noFollow: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}
function identity(stat: FileInfo): [string, string] {
  return [stat.version[0], stat.version[1]];
}
export async function inspectBoundary(
  env: ToolExecutionEnvironment,
  inputs: readonly OperationInput[],
  shell?: PreflightResult,
): Promise<BoundaryFacts> {
  env.assertCurrent?.();
  const { fs, workdir, scopeKey } = env;
  if (!fs.id || !workdir) throw new Error("Missing execution target");
  if (
    env.assertCurrent &&
    ((await fs.realpath(workdir)) !== workdir ||
      !(await fs.stat(workdir)).isDirectory())
  )
    throw new Error("Working directory changed");
  const p = pathFor(fs.paths);
  const resources = await sensitiveResources(fs, currentRoots(env));
  const operations: OperationFact[] = [];
  const items = [
    ...inputs,
    ...(shell?.operations ?? []).map((item) => ({
      operation: item.operation,
      original: item.original,
      literal: true,
      cwd: item.cwd,
      lexical: item.lexical,
    })),
  ];
  for (const input of items) {
    const cwd = input.cwd ?? workdir;
    const lexical =
      "lexical" in input && typeof input.lexical === "string"
        ? input.lexical
        : input.literal
          ? p.resolve(cwd, input.original)
          : resolveToolPath(cwd, input.original, fs.paths);
    const realpath = await fs.targetPath(lexical);
    const info = await stat(env, realpath);
    const type =
      info === undefined
        ? "missing"
        : info.isFile()
          ? "file"
          : info.isDirectory()
            ? "directory"
            : "other";
    const missingParents: string[] = [];
    let parent: OperationFact["parent"];
    if (
      !info &&
      (input.operation === "write" || input.operation === "delete")
    ) {
      let dir = p.dirname(realpath);
      for (;;) {
        const existing = await stat(env, dir);
        if (existing) {
          if (!existing.isDirectory())
            throw new Error("Target parent is not a directory");
          parent = { path: dir, identity: identity(existing) };
          break;
        }
        if (p.dirname(dir) === dir)
          throw new Error("No verified parent for target");
        missingParents.unshift(dir);
        dir = p.dirname(dir);
      }
    }
    const restrictions: OperationFact["restrictions"] =
      type === "other"
        ? ["unsupported-type"]
        : (info && (!info.version[1] || info.version[1] === "0")) ||
            (parent && (!parent.identity[1] || parent.identity[1] === "0"))
          ? ["missing-identity"]
          : [];
    operations.push({
      operation: input.operation,
      original: input.original,
      literal: input.literal,
      cwd,
      fsId: fs.id,
      lexical,
      realpath,
      type,
      identity: info && identity(info),
      version: type === "file" ? info?.version : undefined,
      parent,
      missingParents,
      roots: coveringRoots(env, realpath, input.operation),
      sensitive: classifyResources(resources, lexical, realpath),
      restrictions,
    });
  }
  env.assertCurrent?.();
  return {
    [binding]: env,
    fsId: fs.id,
    cwd: workdir,
    scopeKey,
    operations,
    git: shell?.git ?? [],
    complete: shell?.completeness !== "incomplete",
    incompleteReasons: shell?.incompleteReasons ?? [],
  };
}
export async function recheckBoundary(
  env: ToolExecutionEnvironment,
  previous: BoundaryFacts,
  shell?: PreflightResult,
): Promise<BoundaryReview> {
  if (
    previous[binding] !== env ||
    env.fs.id !== previous.fsId ||
    env.scopeKey !== previous.scopeKey ||
    env.workdir !== previous.cwd
  )
    throw new Error("Execution target or scope changed");
  const current = await inspectBoundary(
    env,
    shell
      ? []
      : previous.operations.map(({ operation, original, cwd, literal }) => ({
          operation,
          original,
          cwd,
          literal,
        })),
    shell,
  );
  const changed: number[] = [],
    coverageChanged: number[] = [];
  for (
    let i = 0;
    i < Math.max(previous.operations.length, current.operations.length);
    i++
  ) {
    const a = previous.operations[i],
      b = current.operations[i];
    if (
      !a ||
      !b ||
      JSON.stringify({ ...a, roots: undefined }) !==
        JSON.stringify({ ...b, roots: undefined })
    )
      changed.push(i);
    if (JSON.stringify(a?.roots) !== JSON.stringify(b?.roots))
      coverageChanged.push(i);
  }
  const gitChanged =
    JSON.stringify(previous.git) !== JSON.stringify(current.git);
  return {
    current,
    changed,
    gitChanged,
    coverageChanged,
    valid:
      !changed.length &&
      !coverageChanged.length &&
      !gitChanged &&
      previous.complete === current.complete &&
      !current.operations.some((f) => f.restrictions.length),
  };
}
/** Bind only this invocation. Never add the approved path to a session root. */
export async function scopedEnvironment(
  env: ToolExecutionEnvironment,
  call: { sessionId: string; callId: string; signal: AbortSignal },
  scope: ExecutionScope,
  shell?: PreflightResult,
): Promise<ToolExecutionEnvironment> {
  call.signal.throwIfAborted();
  if (
    scope.callId !== call.callId ||
    scope.sessionId !== call.sessionId ||
    !(await recheckBoundary(env, scope.facts, shell)).valid
  )
    throw new Error("Execution scope is stale");
  call.signal.throwIfAborted();
  const search = scope.facts.operations.filter((f) => f.operation === "search");
  if (
    search.length &&
    (!scope.search ||
      scope.search.fsId !== env.fs.id ||
      !search.some(
        (f) =>
          pathKey(f.realpath, env.fs.paths) ===
          pathKey(scope.search!.root, env.fs.paths),
      ))
  )
    throw new Error("Missing or invalid search scope");
  const check = (path: string, write: boolean): string => {
    call.signal.throwIfAborted();
    env.assertCurrent?.();
    if (
      !scope.facts.operations.some(
        (f) =>
          (write
            ? f.operation === "write"
            : f.operation === "read" ||
              f.operation === "search" ||
              f.operation === "write") &&
          pathKey(f.realpath, env.fs.paths) === pathKey(path, env.fs.paths),
      )
    )
      throw new Error("Operation outside approved range");
    return path;
  };
  const resolve = (input: string) =>
    resolveToolPath(env.workdir, input, env.fs.paths);
  return {
    ...env,
    searchScope: scope.search,
    resolvePath: (input) => check(resolve(input), false),
    resolvePathForExisting: async (input) =>
      check(await env.fs.realpath(resolve(input)), false),
    resolvePathForWrite: async (input) =>
      check(await env.fs.targetPath(resolve(input)), true),
  };
}
