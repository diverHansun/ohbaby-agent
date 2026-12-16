import type { ToolExecutionEnvironment } from "../execution/types.js";
import { pathFor, pathKey } from "../utils/path-canonicalize.js";
import { containsOrEqualPath } from "./boundary.js";
import { classifyResources, sensitiveResources } from "./denylist.js";

export interface SearchScope {
  readonly fsId: string;
  readonly root: string;
  readonly exclude: readonly string[];
  readonly allowSensitive?: boolean;
}
export interface SearchFilter {
  readonly restricted: boolean;
  readonly excludeTrees: readonly string[];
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
  const resources = await sensitiveResources(
    fs,
    environment.trustedRoots?.() ?? [
      { kind: "workspace", path: environment.workdir },
    ],
  );
  const excluded = new Set(scope?.exclude ?? []);
  for (const value of [...excluded]) excluded.add(await fs.targetPath(value));
  if ([...excluded].some((value) => under(value, root)))
    throw new Error("Excluded search root");
  if (!scope?.allowSensitive) {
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
    async allowFile(file) {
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
/** Literal anchored negative globs go last, after all user patterns. */
export function exclusionArgs(
  root: string,
  trees: readonly string[],
): string[] {
  const path = pathFor();
  return trees.flatMap((tree) => {
    const relative = path.relative(root, tree).split(path.sep).join("/");
    if (!relative || relative.startsWith("../") || relative.includes("\\"))
      throw new Error("Cannot safely exclude search subtree");
    return ["--glob", "!/" + relative.replace(/[*?[\]{}]/gu, "\\$&")];
  });
}
