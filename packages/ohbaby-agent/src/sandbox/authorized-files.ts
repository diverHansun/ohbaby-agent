import type { ToolExecutionEnvironment } from "../execution/types.js";
import { pathKey, resolveToolPath } from "../utils/path-canonicalize.js";
import type { OperationFact } from "./facts.js";

export function authorizedFiles(
  env: ToolExecutionEnvironment,
  op: OperationFact,
  allowSensitive: boolean,
): ToolExecutionEnvironment {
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
  return {
    ...env,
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
    async resolvePathForWrite(p) {
      if (op.operation !== "write") throw new Error("Read-only authorization");
      return check(await fs.targetPath(resolve(p)));
    },
  };
}
