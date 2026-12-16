import type { FileAccessKind } from "../../sandbox/authorized-files.js";
import { requireEnvironment } from "./context.js";
import { resolveWritablePreview } from "./text-files.js";
import type { ToolAdmission } from "../../core/tool-scheduler/tool-admission.js";
import { withToolAdmission } from "../../core/tool-scheduler/tool-admission.js";
import type { ResourceAccess } from "../../core/tool-scheduler/resources.js";
import type {
  Tool,
  ToolExecutionContext,
  ToolExecutionEnvironment,
} from "../../core/tool-scheduler/types.js";
import { pathFor, resolveToolPath } from "../../utils/path-canonicalize.js";
import { getStringParam } from "./params.js";

const displayPath = Symbol("file access display path");
export function fileDisplayPath(
  params: Record<string, unknown>,
  fallback: string,
): string {
  const display: unknown = Reflect.get(params, displayPath);
  return typeof display === "string" ? display : fallback;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
async function readTarget(
  environment: ToolExecutionEnvironment,
  value: string,
): Promise<string> {
  try {
    return await environment.resolvePathForExisting(value);
  } catch (error) {
    if (!isMissing(error)) throw error;
    // A cooperating writer may own an as-yet missing target. Validate the
    // boundary now, and leave existence/content checks inside the resource lease.
    const target = await environment.fs.targetPath(
      environment.resolvePath(value),
    );
    return environment.resolvePath(target);
  }
}

export type FileReadOptions = Pick<ToolAdmission, "toolResultsReadOnly">;

export function withFileAccess(
  tool: Tool,
  kind: FileAccessKind,
  options: FileReadOptions &
    Pick<ToolAdmission, "cleanupOwner" | "fileOpKind"> = {},
): Tool {
  const param = kind === "read" || kind === "write" ? "file_path" : "path";
  function input(params: Record<string, unknown>): string {
    return params[param] === undefined && param === "path"
      ? "."
      : getStringParam(params, param);
  }
  function resource(target: string, tree: boolean): ResourceAccess {
    return {
      kind: "file",
      path: target,
      scope: tree ? "tree" : "file",
      mode: kind === "write" ? "write" : "read",
    };
  }
  return withToolAdmission(tool, {
    ...options,
    fileAccess: kind,
    pathParam: param,
    async plan(params, context) {
      const value = input(params);
      // This permissive identity lookup tolerates targets created by predecessors.
      // Search uses a conservative tree until its actual position in the batch.
      const environment = requireEnvironment(context);
      const lexical = resolveToolPath(
        environment.workdir,
        value,
        environment.fs.paths,
      );
      return [
        {
          ...resource(
            (await environment.fs.resourcePath(lexical))
              .split(pathFor(environment.fs.paths).sep)
              .join("/"),
            kind === "tree" || kind === "search",
          ),
          fsId: environment.fs.id,
        },
      ];
    },
    async resolve(params, context: ToolExecutionContext) {
      const environment = requireEnvironment(context);
      const target =
        kind === "write"
          ? await resolveWritablePreview(environment, input(params))
          : await readTarget(environment, input(params));
      const tree =
        kind === "tree" ||
        (kind === "search" &&
          (await environment.fs.stat(target).then(
            (stats) => stats.isDirectory(),
            (error: unknown) => {
              if (isMissing(error)) return true;
              throw error;
            },
          )));
      return {
        resources: [resource(target, tree)],
        params: {
          ...params,
          [displayPath]: fileDisplayPath(params, input(params)),
          [param]: target,
        },
      };
    },
  });
}
