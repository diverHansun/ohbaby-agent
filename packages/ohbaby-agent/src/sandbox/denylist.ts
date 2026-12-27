import {
  localPaths,
  pathFor,
  pathKey,
  type TargetPathResult,
  type TargetPaths,
  type PathQueries,
} from "../utils/path-canonicalize.js";
import type { DenylistReason } from "./types.js";
import { containsOrEqualPath } from "./boundary.js";
import { isSessionSystemPath, type TrustedRoot } from "./trusted-roots.js";

export const PROJECT_CONFIG_DIR = ".ohbaby";
const startup = new Set([
  ".bash_profile",
  ".bashrc",
  ".profile",
  ".zprofile",
  ".zshrc",
  "microsoft.powershell_profile.ps1",
]);
const templates = new Set([
  ".env.defaults",
  ".env.example",
  ".env.sample",
  ".env.template",
]);
const credentials = [".netrc", ".npmrc", ".git-credentials", "kubeconfig"];
const keySuffixes = [".pem", ".key"];
// Flat literal lists only. No caller patterns or permission levels cross the wire.
export const excludedFileNames = {
  names: [".env", ...startup, ...credentials],
  prefix: ".env.",
  exceptions: [...templates],
  suffixes: keySuffixes,
};
const directories = [
  [".ssh", "ssh-key-dir"],
  [".aws", "aws-credentials"],
  [".gnupg", "gnupg-dir"],
] as const;
export interface SensitiveLocations {
  readonly config?: string;
  readonly data?: string;
  readonly database?: string;
  readonly credentials?: readonly string[];
  readonly projectConfigs?: readonly string[];
}
export interface SensitiveHit {
  readonly reason: DenylistReason;
  readonly basis: "original" | "realpath";
  readonly path: string;
}
export function classifyDenylistedPath(
  value: string,
  rules: TargetPaths = localPaths,
): DenylistReason | undefined {
  return directories.find(([name]) =>
    containsOrEqualPath(pathFor(rules).join(rules.home, name), value, rules),
  )?.[1];
}
export function classifySensitivePath(
  value: string,
  rules: TargetPaths = localPaths,
): DenylistReason | undefined {
  if (
    rules.platform === "posix" &&
    /^\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/environ$/u.test(value)
  )
    return "credential";
  const name = pathFor(rules).basename(value).toLowerCase();
  if (
    (name === ".env" || name.startsWith(excludedFileNames.prefix)) &&
    !templates.has(name)
  )
    return "env-file";
  if (keySuffixes.some((suffix) => name.endsWith(suffix))) return "private-key";
  if (startup.has(name)) return "shell-rc";
  if (credentials.includes(name)) return "credential";
  return undefined;
}
export interface SensitiveResources {
  readonly paths: TargetPaths;
  readonly roots: readonly TrustedRoot[];
  readonly trees: readonly [string, DenylistReason][];
  readonly files: ReadonlyMap<string, DenylistReason>;
}
/** Resolve configured aliases once per check. Never inspect file contents. */
export async function sensitiveResources(
  fs: Pick<
    PathQueries,
    "paths" | "targetPath" | "targetPaths" | "id" | "sensitiveLocations"
  > & {
    stat?(
      path: string,
      options: { noFollow: true },
    ): Promise<{ isDirectory(): boolean; isSymbolicLink?(): boolean }>;
  },
  roots: readonly TrustedRoot[] = [],
  locations = fs.sensitiveLocations?.() ?? {},
): Promise<SensitiveResources> {
  const paths = fs.paths,
    p = pathFor(paths);
  const trees: [string, DenylistReason][] = [];
  const files = new Map<string, DenylistReason>();
  const resolve = async (
    value: string,
    result?: TargetPathResult,
  ): Promise<Set<string>> => {
    const names = new Set([value]);
    try {
      if (result && "error" in result) throw result.error;
      names.add(result ? result.path : await fs.targetPath(value));
    } catch (error) {
      // A missing config is harmless. A known redirect whose destination
      // cannot be resolved must not silently disappear from the filter.
      if (fs.id !== "local" && fs.sensitiveLocations) {
        if (!(error instanceof Error && "code" in error)) throw error;
        if (error.code === "EACCES" || error.code === "EPERM") {
          // A drive constraint can hide an alias. Legacy Windows failures
          // without an origin cannot confirm an ordinary OS refusal either.
          const accountDenied = (cause: Error): boolean => {
            const origin = "origin" in cause ? cause.origin : undefined;
            return (
              origin === "os" ||
              (origin === undefined && paths.platform !== "win32")
            );
          };
          if (!fs.stat || !accountDenied(error)) throw error;
          const entry = await fs
            .stat(value, { noFollow: true })
            .catch((failure: unknown) => {
              if (!(failure instanceof Error && "code" in failure))
                throw failure;
              if (failure.code === "ENOENT") throw error;
              if (
                (failure.code === "EACCES" || failure.code === "EPERM") &&
                accountDenied(failure)
              )
                return;
              throw failure;
            });
          if (entry && entry.isSymbolicLink?.() !== false) throw error;
        } else if (
          error.code !== "ENOENT" &&
          error.code !== "ENOTDIR" &&
          error.code !== "ELOOP"
        )
          throw error;
      }
    }
    return names;
  };
  const merge = (
    names: ReadonlySet<string>,
    reason: DenylistReason,
    tree: boolean,
  ): void => {
    for (const name of names) {
      if (tree) trees.push([name, reason]);
      else files.set(pathKey(name, paths), reason);
    }
  };
  const batch: [string, DenylistReason, boolean][] = [];
  const add = async (
    value: string,
    reason: DenylistReason,
    tree = false,
  ): Promise<void> => {
    if (fs.targetPaths) batch.push([value, reason, tree]);
    else merge(await resolve(value), reason, tree);
  };
  if (locations.config) await add(locations.config, "ohbaby-config", true);
  if (locations.data) await add(locations.data, "ohbaby-data", true);
  if (locations.database && locations.database !== ":memory:") {
    for (const base of new Set([
      locations.database,
      await fs.targetPath(locations.database),
    ]))
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        await add(base + suffix, "ohbaby-data");
  }
  for (const value of locations.projectConfigs ?? [])
    await add(value, "ohbaby-config");
  for (const root of roots) {
    if (root.kind === "workspace")
      await add(p.join(root.path, PROJECT_CONFIG_DIR), "ohbaby-config", true);
    if (
      fs.id === "local" &&
      (root.kind === "sessions" || root.kind === "session-storage")
    )
      trees.push([root.path, "session-data"]);
  }
  for (const [name, reason] of directories) {
    const dir = p.join(paths.home, name);
    if (fs.sensitiveLocations) batch.push([dir, reason, true]);
    else trees.push([dir, reason]);
  }
  for (const name of [
    ".config/gh/hosts.yml",
    ".docker/config.json",
    ".kube/config",
    ".netrc",
    ".npmrc",
    ".git-credentials",
  ]) {
    const value = p.join(paths.home, name);
    files.set(pathKey(value, paths), "credential");
    if (fs.sensitiveLocations) batch.push([value, "credential", false]);
  }
  if (!fs.targetPaths) {
    // Keep each call well below the shared client's pending-request limit.
    for (let i = 0; i < batch.length; i += 4) {
      const group = batch.slice(i, i + 4);
      const pending = group.map(([value]) => resolve(value));
      // Reply order must not decide the order of hits or which failure is reported.
      await Promise.allSettled(pending);
      for (const [j, [, reason, tree]] of group.entries())
        merge(await pending[j], reason, tree);
    }
  }
  for (const value of locations.credentials ?? [])
    await add(value, "credential");
  if (fs.targetPaths && batch.length) {
    // The home directory can itself be a workspace. Match by position so a
    // second .ohbaby lookup can't hide an earlier error for the same path.
    const answers = await fs.targetPaths(batch.map(([value]) => value));
    for (const [i, [value, reason, tree]] of batch.entries())
      merge(await resolve(value, answers[i]), reason, tree);
  }
  return { paths, roots, trees, files };
}
export function isTrustedProductPath(
  { roots, paths }: SensitiveResources,
  path: string,
): boolean {
  return (
    !isSessionSystemPath(roots, path, paths) &&
    roots.some(
      (r) =>
        ["active-skill", "session-scratch", "skill-output"].includes(r.kind) &&
        containsOrEqualPath(r.path, path, paths),
    )
  );
}

export function classifyResources(
  resources: SensitiveResources,
  original: string,
  realpath: string,
): SensitiveHit[] {
  const { paths, trees, files } = resources;
  const hits: SensitiveHit[] = [];
  for (const basis of ["original", "realpath"] as const) {
    const path = basis === "original" ? original : realpath;
    if (basis === "realpath" && original === realpath) continue;
    const add = (reason?: DenylistReason): void => {
      if (reason && !hits.some((h) => h.reason === reason && h.basis === basis))
        hits.push({ reason, basis, path });
    };
    add(classifySensitivePath(path, paths));
    const key = pathKey(path, paths);
    add(files.get(key));
    const exception = isTrustedProductPath(resources, path);
    if (
      !exception &&
      key.split(pathFor(paths).sep).includes(PROJECT_CONFIG_DIR)
    )
      add("ohbaby-config");
    for (const [dir, reason] of trees) {
      if (!containsOrEqualPath(dir, path, paths)) continue;
      if (
        exception &&
        ["ohbaby-config", "ohbaby-data", "session-data"].includes(reason)
      )
        continue;
      add(reason);
    }
  }
  return hits;
}
