import type {
  ToolExecutionEnvironment,
  FileInfo,
  FileVersion,
  PathStat,
  WorkspaceFiles,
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
import type { PreflightResult, ShellOperationFact } from "./types.js";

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
  readonly crossRoot?: boolean;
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
  readonly programs?: PreflightResult["programs"];
  readonly shellPath?: string;
  readonly grants?: readonly (readonly [string, string])[];
  readonly operations: readonly OperationFact[];
  readonly git: readonly GitTarget[];
  readonly incompleteReasons: readonly string[];
  readonly complete: boolean;
}
export interface BoundaryReview {
  readonly current: BoundaryFacts;
  readonly changed: readonly number[];
  readonly programsChanged?: boolean;
  readonly grantsChanged?: boolean;
  readonly gitChanged: boolean;
  readonly coverageChanged: readonly number[];
  readonly valid: boolean;
}
export function currentRoots(
  environment: ToolExecutionEnvironment,
  purpose?: "write",
): readonly TrustedRoot[] {
  const roots = environment.trustedRoots?.() ?? [];
  const selected = environment.workspaces?.(purpose);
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
      (root.kind === "session-scratch" && root.source === environment.fs.id) ||
      !["sessions", "session-storage", "session-scratch"].includes(root.kind),
  );
}
export function coveringRoots(
  env: ToolExecutionEnvironment,
  path: string,
  operation: OperationInput["operation"],
): TrustedRoot[] {
  const roots = currentRoots(env, operation === "write" ? "write" : undefined);
  if (isSessionSystemPath(roots, path)) return [];
  return roots
    .filter(
      (root) =>
        root.kind !== "sessions" &&
        root.kind !== "session-storage" &&
        (!(operation === "write" || operation === "delete") ||
          root.kind !== "active-skill") &&
        containsOrEqualPath(root.path, path, env.fs.paths),
    )
    .sort(
      (a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path),
    );
}
/** Only the starting workspace and the most specific grant per actual target. */
export function authorizationDependencies(
  env: ToolExecutionEnvironment,
  targets: readonly string[],
): NonNullable<BoundaryFacts["grants"]> {
  const available =
    env.directoryGrants?.() ??
    env.workspaces?.().filter((w) => w.fsId === env.fs.id) ??
    [];
  const keys = new Map<string, string>();
  const paths = env.fs.paths;
  if (env.workspaceGrant)
    keys.set(pathKey(env.workdir, paths), env.workspaceGrant);
  for (const target of [env.workdir, ...targets]) {
    const match = available
      .filter((w) => containsOrEqualPath(w.path, target, paths))
      .sort((a, b) => b.path.length - a.path.length)
      .at(0);
    if (match) keys.set(pathKey(match.path, paths), match.grant ?? "initial");
  }
  return [...keys].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
function dependenciesFor(
  env: ToolExecutionEnvironment,
  operations: BoundaryFacts["operations"],
  programs: BoundaryFacts["programs"],
): NonNullable<BoundaryFacts["grants"]> {
  return authorizationDependencies(env, [
    ...operations.flatMap((op) => [op.cwd, op.realpath]),
    ...(programs ?? []).map((p) => p.path),
  ]);
}

/** No I/O between this check and dispatch, including a delayed transport write. */
export function grantsCurrent(
  env: ToolExecutionEnvironment,
  facts: BoundaryFacts,
): boolean {
  return (
    !facts.grants ||
    JSON.stringify(facts.grants) ===
      JSON.stringify(dependenciesFor(env, facts.operations, facts.programs))
  );
}

/** Compare the path before its state, so a redirect keeps its own diagnosis. */
export async function isCanonicalDirectory(
  fs: WorkspaceFiles,
  path: string,
): Promise<boolean> {
  const found = await fs.pathStat?.(path, "realpath");
  if ((found?.path ?? (await fs.realpath(path))) !== path) return false;
  if (found?.error) throw found.error;
  return (found?.info ?? (await fs.stat(path))).isDirectory();
}

async function stat(
  env: ToolExecutionEnvironment,
  path: string,
  found?: PathStat,
): Promise<FileInfo | undefined> {
  try {
    if (found?.error) throw found.error;
    return found?.info ?? (await env.fs.stat(path, { noFollow: true }));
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
  if (env.assertCurrent && !(await isCanonicalDirectory(fs, workdir)))
    throw new Error("Working directory changed");
  const p = pathFor(fs.paths);
  const resources = await sensitiveResources(fs, currentRoots(env));
  const operations: OperationFact[] = [];
  const reasons = new Set(shell?.incompleteReasons);
  type Item = OperationInput &
    Partial<Pick<ShellOperationFact, "lexical" | "copy">>;
  const items: Item[] = [
    ...inputs,
    ...(shell?.operations ?? []).map((item) => ({
      operation: item.operation,
      original: item.original,
      literal: true,
      cwd: item.cwd,
      lexical: item.lexical,
      copy: item.copy,
    })),
  ];
  async function inspect(input: Item): Promise<OperationFact> {
    const cwd = input.cwd ?? workdir;
    const lexical =
      input.lexical ??
      (input.literal
        ? p.resolve(cwd, input.original)
        : resolveToolPath(cwd, input.original, fs.paths));
    // A shell write is watched after it resolves and before its state is read.
    const watched = shell && input.operation === "write";
    const found = watched
      ? undefined
      : await fs.pathStat?.(lexical, "targetPath");
    const realpath = found?.path ?? (await fs.targetPath(lexical));
    if (watched) env.watchWrite?.(realpath);
    const info = await stat(env, realpath, found);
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
    const crossRoot =
      !shell &&
      input.operation === "write" &&
      !!env.bindWrite &&
      !env.containsTrustedPath?.(realpath, lexical);
    if (
      crossRoot ||
      (!info && (input.operation === "write" || input.operation === "delete"))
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
      type === "other" &&
      (input.operation === "write" || input.operation === "delete")
        ? ["unsupported-type"]
        : (info && (!info.version[1] || info.version[1] === "0")) ||
            (parent && (!parent.identity[1] || parent.identity[1] === "0"))
          ? ["missing-identity"]
          : [];
    return {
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
      ...(crossRoot && { crossRoot }),
      missingParents,
      roots: coveringRoots(env, realpath, input.operation),
      sensitive: classifyResources(resources, lexical, realpath),
      restrictions,
    };
  }
  for (const input of items) {
    const fact = await inspect(input);
    operations.push(fact);
    if (!input.copy || fact.type !== "directory") continue;
    for (const source of input.copy.sources) {
      const name = p.basename(source);
      // Recursive copies of directory contents (including BSD src/) may
      // merge into an existing tree without a distinct child destination.
      if (
        !name ||
        name === "." ||
        name === ".." ||
        (input.copy.recursive && source.endsWith("/"))
      ) {
        reasons.add("Copy destination contents cannot be enumerated.");
        continue;
      }
      const child = await inspect({
        operation: "write",
        original: p.join(fact.realpath, name),
        literal: true,
        cwd: fact.cwd,
      });
      operations.push(child);
      if (input.copy.recursive && child.type === "directory")
        reasons.add("Recursive copy into an existing directory.");
    }
  }
  env.assertCurrent?.();
  return {
    [binding]: env,
    fsId: fs.id,
    cwd: workdir,
    scopeKey,
    grants: dependenciesFor(env, operations, shell?.programs),
    operations,
    programs: shell?.programs,
    shellPath: shell?.shellPath,
    git: shell?.git ?? [],
    complete: shell?.completeness !== "incomplete" && !reasons.size,
    incompleteReasons: [...reasons],
  };
}
export function assertSupportedTargets(facts: BoundaryFacts): void {
  if (facts.operations.some((op) => op.restrictions.length))
    throw new Error("Target type or identity is unavailable");
}

async function sameParent(
  env: ToolExecutionEnvironment,
  a: OperationFact,
  b: OperationFact,
): Promise<boolean> {
  if (a.parent?.path === b.parent?.path)
    return (
      JSON.stringify(a.parent?.identity) === JSON.stringify(b.parent?.identity)
    );
  // A sibling write may have filled in part of the missing directory chain.
  // Keep the original anchor pinned even when the nearest parent advances.
  if (!a.parent || !b.parent || !a.missingParents.includes(b.parent.path))
    return false;
  const anchor = await stat(env, a.parent.path);
  return (
    !!anchor?.isDirectory() &&
    JSON.stringify(identity(anchor)) === JSON.stringify(a.parent.identity)
  );
}

function boundaryIdentity(fact: OperationFact): string {
  const {
    operation,
    original,
    literal,
    cwd,
    fsId,
    lexical,
    realpath,
    type,
    identity,
    sensitive,
    restrictions,
  } = fact;
  return JSON.stringify([
    operation,
    original,
    literal,
    cwd,
    fsId,
    lexical,
    realpath,
    type,
    identity,
    operation === "execute" ? fact.version : undefined,
    sensitive,
    restrictions,
  ]);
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
    const a = previous.operations.at(i),
      b = current.operations.at(i);
    if (
      !a ||
      !b ||
      boundaryIdentity(a) !== boundaryIdentity(b) ||
      !(await sameParent(env, a, b))
    )
      changed.push(i);
    if (JSON.stringify(a?.roots) !== JSON.stringify(b?.roots))
      coverageChanged.push(i);
  }
  const programsChanged =
    previous.shellPath !== current.shellPath ||
    JSON.stringify(previous.programs) !== JSON.stringify(current.programs);
  const grantsChanged =
    JSON.stringify(previous.grants) !== JSON.stringify(current.grants);
  const gitChanged =
    JSON.stringify(previous.git) !== JSON.stringify(current.git);
  return {
    current,
    changed,
    programsChanged,
    grantsChanged,
    gitChanged,
    coverageChanged,
    valid:
      !changed.length &&
      !coverageChanged.length &&
      !programsChanged &&
      !grantsChanged &&
      !gitChanged &&
      previous.complete === current.complete &&
      !current.operations.some((f) => f.restrictions.length),
  };
}
