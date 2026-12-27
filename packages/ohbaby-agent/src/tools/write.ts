import {
  withFileAccess,
  fileDisplayPath,
  readTarget,
} from "./utils/file-access.js";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import { getStringParam } from "./utils/params.js";
import {
  assertMutationBudget,
  assertWellFormedUnicode,
  boundedDiff,
  diffPreviewMessage,
  omittedDiff,
  WRITE_MAX_BYTES,
  DIFF_INPUT_MAX_BYTES,
} from "./utils/mutation-budgets.js";
import { ensureWritableParent } from "./utils/files.js";
import { requireEnvironment } from "./utils/context.js";
import { resourcePathFor } from "../core/tool-scheduler/resources.js";
import { withFileLock } from "./utils/file-locks.js";
import {
  detectLineEnding,
  FILE_PATH_SCHEMA,
  getDryRunParam,
  resolveExistingFileIfPresent,
  resolveWritableFile,
  withUtf8Bom,
  writeWithFileHistory,
} from "./utils/text-files.js";

import { FileVersions, assertFileVersion } from "./utils/file-versions.js";

export function createWriteTool(versions = new FileVersions()): Tool {
  return withFileAccess(
    {
      name: "write",
      description:
        "Create or overwrite a file with UTF-8 text (use instead of echo >/cat <<EOF; creates missing parent directories). 20 MiB budget; no prior read is needed for a complete rewrite. Preserves UTF-8 BOM; refuses unreadable or binary targets and lone Unicode surrogates. Use edit for targeted changes. Dry-run diffs have separate limits and may be omitted.",
      parametersJsonSchema: {
        additionalProperties: false,
        properties: {
          content: { type: "string" },
          dry_run: {
            type: "boolean",
            description:
              "Preview only. Read permissions apply. Saving the change requires a separate write check.",
          },
          file_path: FILE_PATH_SCHEMA,
        },
        required: ["file_path", "content"],
        type: "object",
      },
      source: "builtin",
      category: "write",
      async execute(params, context): Promise<ToolExecutionResult> {
        const inputPath = getStringParam(params, "file_path");
        const content = getStringParam(params, "content", { allowEmpty: true });
        context.signal.throwIfAborted();
        assertMutationBudget(
          "Write content",
          Buffer.byteLength(content),
          WRITE_MAX_BYTES,
        );
        assertWellFormedUnicode(content, "Write content");
        const environment = requireEnvironment(context);
        const dryRun = getDryRunParam(params);
        const missing = environment.approvedWrite?.scope.missingParents;
        let directoriesCreated = false;
        try {
          if (!dryRun && (!missing || missing.length)) {
            await ensureWritableParent(environment, inputPath, context.signal);
            directoriesCreated =
              environment.fs.id === "local"
                ? !!environment.approvedWrite?.progress.createdCount
                : !!missing?.length;
            context.signal.throwIfAborted();
          }
          if (directoriesCreated) await environment.approvedWrite?.check();
          const resolvedPath = dryRun
            ? await readTarget(environment, inputPath)
            : await resolveWritableFile(environment, inputPath);
          return await withFileLock(
            resolvedPath,
            async () => {
              // Check the target again after acquiring its write lease.
              const lockedExistingPath = await resolveExistingFileIfPresent(
                environment,
                inputPath,
              );
              const existed = lockedExistingPath !== undefined;
              if (
                !dryRun &&
                !existed &&
                versions.observed(context, resolvedPath)
              ) {
                versions.remember(context, resolvedPath, undefined);
                throw new Error(
                  `File has been removed since it was observed: ${inputPath}. Retry only if you intend to recreate it.`,
                );
              }
              if (dryRun && environment.approvedRead && !existed)
                throw new Error("Preview target changed.");
              const existing = existed
                ? await environment.fs.readWriteTarget({
                    filePath: lockedExistingPath,
                    noFollow: true,
                    expectedDeviceInode: environment.approvedRead?.identity,
                    previewBudget:
                      DIFF_INPUT_MAX_BYTES - Buffer.byteLength(content),
                    signal: context.signal,
                  })
                : undefined;
              if (
                lockedExistingPath !== undefined &&
                lockedExistingPath !== resolvedPath
              )
                throw new Error(
                  "Write target changed. Check the path and retry.",
                );
              if (existing)
                assertFileVersion(
                  inputPath,
                  existing.version,
                  versions.observed(
                    context,
                    lockedExistingPath ?? resolvedPath,
                  ),
                );
              assertMutationBudget(
                "Write content",
                Buffer.byteLength(content) +
                  (existing?.bom && !content.startsWith("\uFEFF") ? 3 : 0),
                WRITE_MAX_BYTES,
              );
              const contentToWrite = withUtf8Bom(
                content,
                existing?.bom ?? false,
              );
              assertMutationBudget(
                "Write content",
                Buffer.byteLength(contentToWrite),
                WRITE_MAX_BYTES,
              );
              context.signal.throwIfAborted();
              const preview =
                existing && existing.previewText === undefined
                  ? omittedDiff(
                      `combined input exceeds ${String(DIFF_INPUT_MAX_BYTES)} bytes`,
                    )
                  : boundedDiff(
                      (existing?.previewText ?? "").replace(/^\uFEFF/u, ""),
                      contentToWrite.replace(/^\uFEFF/u, ""),
                    );
              context.signal.throwIfAborted();
              if (dryRun) {
                const diff = diffPreviewMessage(preview);
                const bytes = Buffer.byteLength(contentToWrite, "utf8");

                return {
                  output: ["Dry run: no changes written.", diff].join("\n"),
                  metadata: {
                    bytes,
                    created: !existed,
                    ...preview,
                    dryRun: true,
                    encoding: "utf8",
                    lineEnding: detectLineEnding(content),
                    mtimeMs: existing?.mtimeMs,
                    path: resolvedPath,
                    sizeBytes: bytes,
                    wouldCreate: !existed,
                  },
                };
              }
              const written = await writeWithFileHistory(
                context,
                resolvedPath,
                contentToWrite,
                existing?.version,
                existing?.previewText,
              );
              versions.remember(context, resolvedPath, written.version);
              const bytes = Buffer.byteLength(contentToWrite, "utf8");

              return {
                output: [
                  `Wrote ${String(bytes)} bytes to ${fileDisplayPath(params, inputPath)}.`,
                  ...(directoriesCreated
                    ? ["Parent directories created."]
                    : []),
                  written.metadataWarning,
                ]
                  .filter(Boolean)
                  .join("\n"),
                metadata: {
                  bytes,
                  created: !existed,
                  ...(directoriesCreated ? { directoriesCreated } : {}),
                  ...preview,
                  encoding: "utf8",
                  lineEnding: detectLineEnding(content),
                  mtimeMs: written.mtimeMs,
                  ...(written.metadataWarning
                    ? { metadataWarning: written.metadataWarning }
                    : {}),
                  path: resolvedPath,
                  sizeBytes: written.sizeBytes,
                },
              };
            },
            {
              signal: context.signal,
              lease: context.resourceLease,
              readOnly: dryRun,
              resourcePath: resourcePathFor(environment),
            },
          );
        } catch (error) {
          const count = environment.approvedWrite?.progress.createdCount;
          if (!directoriesCreated && !count) throw error;
          const detail = error instanceof Error ? error.message : String(error);
          const metadata =
            error &&
            typeof error === "object" &&
            "metadata" in error &&
            typeof error.metadata === "object"
              ? error.metadata
              : {};
          throw Object.assign(
            new Error("Parent directories created. File write: " + detail, {
              cause: error,
            }),
            {
              metadata: {
                ...metadata,
                directoriesCreated: true,
                ...(count && { directoriesCreatedCount: count }),
              },
            },
          );
        }
      },
    },
    "write",
    { fileOpKind: "modified", preview: true },
  );
}
