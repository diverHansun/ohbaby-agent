import { currentRoots } from "./facts.js";
import type { ToolExecutionEnvironment } from "../execution/types.js";
import { pathFor, pathKey } from "../utils/path-canonicalize.js";
import { containsOrEqualPath } from "./boundary.js";
import {
  classifyResources,
  isTrustedProductPath,
  PROJECT_CONFIG_DIR,
  sensitiveResources,
} from "./denylist.js";

export interface SearchScope {
  readonly fsId: string;
  readonly root: string;
  readonly exclude: readonly string[];
  readonly allowSensitive?: boolean;
}
export interface SearchFilter {
  readonly restricted: boolean;
  readonly excludeTrees: readonly string[];
  /** Literal entry names to prune at any depth, before descending. */
  readonly excludeNames: readonly string[];
  readonly caseSensitive: boolean;
  readonly allowFile: (path: string) => Promise<boolean>;
}
interface SearchRules extends Omit<SearchFilter, "allowFile"> {
  readonly excludeFiles: readonly string[];
  readonly allowSensitive: boolean;
}

// Only a filter made here has a known, serializable equivalent. Copying the
// object or replacing its callback must not silently weaken a remote search.
const remoteRules = new WeakMap<
  SearchFilter,
  {
    root: string;
    fsId: string;
    callback: SearchFilter["allowFile"];
    rules: SearchRules;
  }
>();

export function remoteSearchRules(
  filter: SearchFilter,
  fsId: string,
  root: string,
): SearchRules | undefined {
  const saved = remoteRules.get(filter);
  if (
    saved?.fsId !== fsId ||
    saved.root !== root ||
    saved.callback !== filter.allowFile
  )
    return undefined;
  return saved.rules;
}

export async function searchFilter(
  environment: ToolExecutionEnvironment,
  root: string,
  mode: "names" | "content" = "names",
): Promise<SearchFilter> {
  const { fs, searchScope: scope } = environment;
  const paths = fs.paths;
  const under = (parent: string, value: string): boolean =>
    containsOrEqualPath(parent, value, paths);
  if (scope && (scope.fsId !== fs.id || !under(scope.root, root)))
    throw new Error("Search outside authorized range");
  const excluded = new Set(scope?.exclude ?? []);
  for (const value of [...excluded]) excluded.add(await fs.targetPath(value));
  if ([...excluded].some((value) => under(value, root)))
    throw new Error("Excluded search root");
  // Permission to see sensitive names does not make virtual files safe to scan.
  if (
    mode === "content" &&
    (environment.platform ??
      (fs.id === "local" ? process.platform : undefined)) === "linux"
  ) {
    for (const tree of ["/proc", "/sys"]) {
      if (under(tree, root))
        throw new Error("Grep cannot search Linux system files.");
      if (under(root, tree)) excluded.add(tree);
    }
  }
  // Only filtering reads this table. Access checks build their own.
  const resources = scope?.allowSensitive
    ? undefined
    : await sensitiveResources(fs, currentRoots(environment));
  const excludeNames: string[] = [];
  if (resources) {
    if (
      !environment.expectedReadIdentity &&
      !isTrustedProductPath(resources, root)
    ) {
      if (
        pathKey(root, paths)
          .split(pathFor(paths).sep)
          .includes(PROJECT_CONFIG_DIR)
      )
        throw new Error("Excluded search root");
      excludeNames.push(PROJECT_CONFIG_DIR);
    }
    for (const [tree] of resources.trees)
      if (under(root, tree) && pathKey(tree, paths) !== pathKey(root, paths))
        excluded.add(tree);
  }
  const excludeTrees = [...excluded].filter((value) => under(root, value));
  let restricted = false;
  for (const value of excludeTrees) {
    try {
      await fs.stat(value, { noFollow: true });
      restricted = true;
      break;
    } catch (error) {
      // We can still prune a known exclusion even when stat is forbidden.
      if (!(error instanceof Error && "code" in error)) throw error;
      if (error.code === "ENOENT") continue;
      if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
      restricted = true;
      break;
    }
  }
  const filter: SearchFilter = {
    restricted,
    excludeTrees,
    excludeNames,
    caseSensitive: paths.caseSensitive,
    async allowFile(file): Promise<boolean> {
      const target = await fs.realpath(file);
      if (
        !under(root, target) ||
        pathKey(file, paths) !== pathKey(target, paths) ||
        excludeTrees.some((dir) => under(dir, target))
      )
        return false;
      return (
        !resources ||
        classifyResources(resources, file, target).every(
          (hit) =>
            !!environment.expectedReadIdentity &&
            ["ohbaby-config", "ohbaby-data", "session-data"].includes(
              hit.reason,
            ),
        )
      );
    },
  };
  if (fs.id !== "local") {
    const ignoreProduct = (reason: string): boolean =>
      !!environment.expectedReadIdentity &&
      ["ohbaby-config", "ohbaby-data", "session-data"].includes(reason);
    const trustedProduct = !!resources && isTrustedProductPath(resources, root);
    const blockedRoot =
      !!resources &&
      resources.trees.some(
        ([tree, reason]) =>
          under(tree, root) &&
          !ignoreProduct(reason) &&
          !(
            trustedProduct &&
            ["ohbaby-config", "ohbaby-data", "session-data"].includes(reason)
          ),
      );
    remoteRules.set(filter, {
      root,
      fsId: fs.id,
      callback: filter.allowFile,
      rules: {
        restricted,
        caseSensitive: paths.caseSensitive,
        allowSensitive: !resources,
        excludeTrees: blockedRoot ? [root] : [...excludeTrees],
        excludeNames: [...excludeNames],
        excludeFiles: resources
          ? [...resources.files]
              .filter(
                ([file, reason]) => under(root, file) && !ignoreProduct(reason),
              )
              .map(([file]) => file)
          : [],
      },
    });
  }
  return filter;
}
/** Negative globs go last so user patterns cannot re-open excluded trees. */
export function exclusionArgs(root: string, filter: SearchFilter): string[] {
  const path = pathFor();
  const args = filter.excludeTrees.flatMap((tree) => {
    const relative = path.relative(root, tree).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || relative.includes("\\"))
      throw new Error("Cannot safely exclude search subtree");
    return ["--glob", "!/" + relative.replace(/[*?[\]{}]/gu, "\\$&")];
  });
  for (const name of filter.excludeNames)
    args.push(filter.caseSensitive ? "--glob" : "--iglob", "!" + name);
  return args;
}
