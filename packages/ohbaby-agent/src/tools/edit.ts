import { withFileAccess } from "./utils/file-access.js";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import { getBooleanParam, getStringParam } from "./utils/params.js";
import {
  assertMutationBudget,
  assertWellFormedUnicode,
  boundedDiff,
  diffPreviewMessage,
  EDIT_MAX_BYTES,
} from "./utils/mutation-budgets.js";
import { requireEnvironment } from "./utils/context.js";
import { findEditMatch } from "./utils/edit-match.js";
import { resourcePathFor } from "../core/tool-scheduler/resources.js";
import { withFileLock } from "./utils/file-locks.js";
import {
  convertToLineEnding,
  FILE_PATH_SCHEMA,
  getDryRunParam,
  readTextFileContent,
  resolveWritableFile,
  withUtf8Bom,
  writeWithFileHistory,
  type LineEnding,
} from "./utils/text-files.js";

function preferredEditLineEnding(lineEnding: LineEnding): LineEnding {
  return lineEnding === "CRLF" ? "CRLF" : "LF";
}

import { FileVersions, assertFileVersion } from "./utils/file-versions.js";

export function createEditTool(versions = new FileVersions()): Tool {
  return withFileAccess(
    {
      name: "edit",
      description:
        "Read the relevant text with read or bash before editing. Replace unique text in an existing UTF-8/BOM file (use instead of sed -i/perl -i; fails without changing the file if old_string has no unique match). 10 MiB original/result budget; rejects invalid UTF-8 and lone Unicode surrogates; diff previews have separate limits and may be omitted. Exact old_string matches preferred; fallback bounded indentation/whitespace fuzzy matching can collapse spaces, tabs, and newlines, so include surrounding context.",
      parametersJsonSchema: {
        additionalProperties: false,
        properties: {
          dry_run: {
            type: "boolean",
            description:
              "Preview only. Read permissions apply. Saving the change requires a separate write check.",
          },
          file_path: FILE_PATH_SCHEMA,
          new_string: {
            description: "Replacement text.",
            type: "string",
          },
          old_string: {
            description:
              "Text to replace. Include enough surrounding context so the match is unique. Whitespace fuzzy matching may collapse spaces, tabs, and newlines inside a candidate when exact matching fails.",
            type: "string",
          },
          replace_all: {
            description:
              "Replace all exact old_string matches. Fuzzy matching is only used for single replacements.",
            type: "boolean",
          },
        },
        required: ["file_path", "old_string", "new_string"],
        type: "object",
      },
      source: "builtin",
      category: "write",
      async execute(params, context): Promise<ToolExecutionResult> {
        const inputPath = getStringParam(params, "file_path");
        const oldString = getStringParam(params, "old_string");
        const newString = getStringParam(params, "new_string", {
          allowEmpty: true,
        });
        const replaceAll = getBooleanParam(params, "replace_all", false);
        context.signal.throwIfAborted();
        assertMutationBudget(
          "Edit old_string",
          Buffer.byteLength(oldString),
          EDIT_MAX_BYTES,
        );
        assertMutationBudget(
          "Edit new_string",
          Buffer.byteLength(newString),
          EDIT_MAX_BYTES,
        );
        assertWellFormedUnicode(oldString, "Edit old_string");
        assertWellFormedUnicode(newString, "Edit new_string");
        const dryRun = getDryRunParam(params);
        const environment = requireEnvironment(context);
        const existingPath =
          await environment.resolvePathForExisting(inputPath);
        const writePath = dryRun
          ? existingPath
          : await resolveWritableFile(environment, inputPath);
        return await withFileLock(
          writePath,
          async () => {
            if (existingPath !== writePath)
              throw new Error("Edit target changed. Check the path and retry.");
            const file = await readTextFileContent(
              environment.fs,
              existingPath,
              inputPath,
              context.signal,
              environment.approvedRead?.identity,
            );
            assertFileVersion(
              inputPath,
              file.version,
              versions.observed(context, existingPath),
            );
            const editLineEnding = preferredEditLineEnding(file.lineEnding);
            const oldStringForFile = convertToLineEnding(
              oldString,
              editLineEnding,
              { label: "Edit normalized old_string", limit: EDIT_MAX_BYTES },
            );
            const newStringForFile = convertToLineEnding(
              newString,
              editLineEnding,
              { label: "Edit normalized new_string", limit: EDIT_MAX_BYTES },
            );
            const match = findEditMatch({
              content: file.text,
              oldString: oldStringForFile,
              replaceAll,
            });
            const replacementCount = match.replacementCount;
            const resultBytes =
              Buffer.byteLength(file.text) +
              replacementCount *
                (Buffer.byteLength(newStringForFile) -
                  Buffer.byteLength(match.text)) +
              (file.bom ? 3 : 0);
            assertMutationBudget("Edit result", resultBytes, EDIT_MAX_BYTES);
            context.signal.throwIfAborted();
            const updated = replaceAll
              ? file.text.replaceAll(match.text, () => newStringForFile)
              : `${file.text.slice(0, match.start)}${newStringForFile}${file.text.slice(match.end)}`;
            const preview = boundedDiff(file.text, updated);
            const diff = diffPreviewMessage(preview);
            if (dryRun) {
              return {
                output: [
                  "Dry run: no changes written.",
                  `Replacements: ${String(replacementCount)}`,
                  diff,
                ].join("\n"),
                metadata: {
                  ...preview,
                  dryRun: true,
                  encoding: file.encoding,
                  lineEnding: file.lineEnding,
                  mtimeMs: file.mtimeMs,
                  path: writePath,
                  replacementCount,
                  sizeBytes: Buffer.byteLength(
                    withUtf8Bom(updated, file.bom),
                    "utf8",
                  ),
                },
              };
            }
            const written = await writeWithFileHistory(
              context,
              writePath,
              withUtf8Bom(updated, file.bom),
              file.version,
              file.original,
            );
            versions.remember(context, writePath, written.version);

            return {
              output: [
                `Replacements: ${String(replacementCount)}`,
                diff,
                written.metadataWarning,
              ]
                .filter(Boolean)
                .join("\n"),
              metadata: {
                ...preview,
                encoding: file.encoding,
                lineEnding: file.lineEnding,
                mtimeMs: written.mtimeMs,
                ...(written.metadataWarning
                  ? { metadataWarning: written.metadataWarning }
                  : {}),
                path: writePath,
                replacementCount,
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
      },
    },
    "write",
    { fileOpKind: "modified", preview: true },
  );
}
