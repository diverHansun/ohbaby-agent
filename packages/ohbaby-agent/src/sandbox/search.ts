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
  allowFile(path: string): Promise<boolean>;
}
export async function searchFilter(
  environment: ToolExecutionEnvironment,
  root: string,
): Promise<SearchFilter> {
  const { fs, searchScope: scope } = environment;
  const paths = fs.paths;
  const under = (parent: string, value: string): boolean =>
    containsOrEqualPath(parent, value, paths);
  if (scope && (scope.fsId !== fs.id || !under(scope.root, root)))
    throw new Error("Search outside authorized range");
  const resources = await sensitiveResources(fs, currentRoots(environment));
  const excluded = new Set(scope?.exclude ?? []);
  for (const value of [...excluded]) excluded.add(await fs.targetPath(value));
  if ([...excluded].some((value) => under(value, root)))
    throw new Error("Excluded search root");
  const excludeNames: string[] = [];
  if (!scope?.allowSensitive) {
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
      if (
        !(error instanceof Error && "code" in error && error.code === "ENOENT")
      )
        throw error;
    }
  }
  return {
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
        !!scope?.allowSensitive ||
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
