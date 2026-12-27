import type { FileAccessKind } from "../../sandbox/authorized-files.js";
import { isLinuxSystemPath } from "../../execution/snapshot.js";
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
export async function readTarget(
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
      resolveToolPath(environment.workdir, value, environment.fs.paths),
    );
    return environment.resolvePath(target);
  }
}

/** Only the kind. Callers that need a version or size still query the file. */
export async function targetKind(
  environment: ToolExecutionEnvironment,
  path: string,
): Promise<"file" | "directory" | "other"> {
  const approved = environment.approvedRead;
  if (approved?.settled && approved.path === path) return approved.kind;
  const stats = await environment.fs.stat(path);
  return stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other";
}

export function isFilePreview(
  admission: Pick<ToolAdmission, "preview"> | undefined,
  params: Record<string, unknown>,
): boolean {
  return admission?.preview === true && params.dry_run === true;
}

export type FileReadOptions = Pick<ToolAdmission, "toolResultsReadOnly">;

export function withFileAccess(
  tool: Tool,
  kind: FileAccessKind,
  options: FileReadOptions &
    Pick<ToolAdmission, "cleanupOwner" | "fileOpKind" | "preview"> = {},
): Tool {
  const param = kind === "read" || kind === "write" ? "file_path" : "path";
  function input(params: Record<string, unknown>): string {
    return params[param] === undefined && param === "path"
      ? "."
      : getStringParam(params, param);
  }
  function resource(
    target: string,
    tree: boolean,
    params: Record<string, unknown>,
  ): ResourceAccess {
    return {
      kind: "file",
      path: target,
      scope: tree ? "tree" : "file",
      mode:
        kind === "write" && !isFilePreview(options, params) ? "write" : "read",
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
            params,
          ),
          fsId: environment.fs.id,
        },
      ];
    },
    async resolve(params, context: ToolExecutionContext) {
      const environment = requireEnvironment(context);
      const target =
        kind === "write" && !isFilePreview(options, params)
          ? await resolveWritablePreview(environment, input(params))
          : await readTarget(environment, input(params));
      if (
        kind === "write" &&
        isLinuxSystemPath(
          environment.platform ??
            (environment.fs.id === "local" ? process.platform : ""),
          target,
        )
      )
        throw new Error(
          "Cannot modify or preview Linux system files. Snapshots have no stable version.",
        );
      const tree =
        kind === "tree" ||
        (kind === "search" &&
          (await targetKind(environment, target).then(
            (type) => type === "directory",
            (error: unknown) => {
              if (isMissing(error)) return true;
              throw error;
            },
          )));
      return {
        resources: [resource(target, tree, params)],
        params: {
          ...params,
          [displayPath]: fileDisplayPath(params, input(params)),
          [param]: target,
        },
      };
    },
  });
}
