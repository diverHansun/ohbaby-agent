import { isLinuxSystemPath, isSnapshotTarget } from "../execution/snapshot.js";
import { verifyRemoteWrite } from "../services/remote-writes.js";
import { withFileAccess, type FileReadOptions } from "./utils/file-access.js";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import {
  getNumberParam,
  getStringParam,
  ToolParameterError,
} from "./utils/params.js";
import { requireEnvironment } from "./utils/context.js";
import {
  DEFAULT_READ_LIMIT,
  FILE_PATH_SCHEMA,
  MAX_READ_LIMIT,
} from "./utils/text-files.js";

import { FileVersions } from "./utils/file-versions.js";

export function createReadTool(
  versions = new FileVersions(),
  options: FileReadOptions = {},
): Tool {
  return withFileAccess(
    {
      name: "read",
      description:
        "Read a UTF-8 file with line numbers (call in parallel for multiple files). Returns up to limit lines or 50 KiB first (continued partial line counts as one). Resume only when a cursor is returned. Reading a system snapshot again takes a new sample. Offset scans cap at 64 MiB. Restart if the file changed between pages.",
      parametersJsonSchema: {
        additionalProperties: false,
        properties: {
          file_path: FILE_PATH_SCHEMA,
          verify_write: {
            type: "string",
            description:
              "Check an uncertain remote write by its attempt ID. Compares the whole file without returning its contents.",
          },
          limit: {
            minimum: 1,
            maximum: MAX_READ_LIMIT,
            type: "integer",
            description:
              "Maximum source lines represented in this call (default: 2000). A continued partial line counts as one line. The output byte limit may stop the response earlier.",
          },
          cursor: {
            type: "string",
            description:
              "Opaque continuation cursor returned by read. Pass it unchanged to resume. Cannot be combined with offset. Each call has its own line limit, including the continued partial line.",
          },
          offset: {
            description: "1-based start line (default: 1; not with cursor).",
            minimum: 1,
            type: "integer",
          },
        },
        required: ["file_path"],
        type: "object",
      },
      source: "builtin",
      category: "readonly",
      annotations: { readOnlyHint: true },
      async execute(params, context): Promise<ToolExecutionResult> {
        if (params.cursor !== undefined && params.offset !== undefined)
          throw new ToolParameterError(
            "cursor cannot be combined with offset.",
          );
        const cursor =
          params.cursor === undefined
            ? undefined
            : getStringParam(params, "cursor");
        const inputPath = getStringParam(params, "file_path");
        const offset = getNumberParam(params, "offset", {
          defaultValue: 1,
          integer: true,
          min: 1,
          max: Number.MAX_SAFE_INTEGER,
        });
        const limit = getNumberParam(params, "limit", {
          defaultValue: DEFAULT_READ_LIMIT,
          integer: true,
          max: MAX_READ_LIMIT,
          min: 1,
        });
        const environment = requireEnvironment(context);
        const platform =
          environment.platform ??
          (environment.fs.id === "local" ? process.platform : "");
        if (params.verify_write !== undefined) {
          // Recheck the approved target even when its final component has gone.
          const resolvedPath = environment.resolvePath(
            await environment.fs.targetPath(inputPath),
          );
          if (isLinuxSystemPath(platform, resolvedPath))
            throw new ToolParameterError(
              "Cannot verify writes to Linux system files. Snapshots have no stable version.",
            );
          const output = await verifyRemoteWrite(
            context,
            environment,
            resolvedPath,
            getStringParam(params, "verify_write"),
          );
          return { output, metadata: { path: resolvedPath } };
        }
        const resolvedPath =
          await environment.resolvePathForExisting(inputPath);
        const input = {
          filePath: resolvedPath,
          offset,
          limit,
          cursor,
          signal: context.signal,
        };
        const expected = environment.expectedReadIdentity?.(resolvedPath);
        const target = environment.approvedRead;
        if (isLinuxSystemPath(platform, resolvedPath)) {
          if (!isSnapshotTarget(platform, resolvedPath))
            throw new Error(
              "This Linux system file is not supported for bounded text reads.",
            );
          if (
            expected ||
            target?.kind !== "file" ||
            target.path !== resolvedPath
          )
            throw new Error("Snapshot requires an approved file target.");
          if (!environment.fs.readSnapshot)
            throw new Error("This environment does not support snapshots.");
          const page = await environment.fs.readSnapshot(
            input,
            target.identity,
          );
          return { output: page.output, metadata: page.metadata };
        }
        const page = await environment.fs.readPage({
          ...input,
          expectedDeviceInode: expected ?? target?.identity,
        });
        if (page.version)
          versions.remember(context, resolvedPath, page.version);
        return { output: page.output, metadata: page.metadata };
      },
    },
    "read",
    { ...options, fileOpKind: "read" },
  );
}
