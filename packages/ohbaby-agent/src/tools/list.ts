import { containsOrEqualPath } from "../sandbox/boundary.js";
import { pathFor } from "../utils/path-canonicalize.js";
import { searchFilter } from "../sandbox/search.js";
import { withFileAccess, type FileReadOptions } from "./utils/file-access.js";
import type {
  Tool,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import {
  getNumberParam,
  getOptionalStringParam,
  getStringArrayParam,
} from "./utils/params.js";
import { persistDisplayedOutput } from "./utils/output.js";
import { requireEnvironment } from "./utils/context.js";
import { DEFAULT_SEARCH_LIMIT, FILE_PATH_SCHEMA } from "./utils/text-files.js";

export function createListTool(options: FileReadOptions = {}): Tool {
  return withFileAccess(
    {
      name: "list",
      description:
        "List immediate entries of one directory (use instead of ls; use glob recursively). Includes hidden entries, always skips .git, node_modules, and dist, and returns sorted names (directories end with /).",
      parametersJsonSchema: {
        additionalProperties: false,
        properties: {
          ignore: {
            description: "Exact entry names to omit (not globs).",
            items: { type: "string" },
            type: "array",
          },
          limit: {
            description: "Maximum entries (default: 100).",
            minimum: 1,
            type: "integer",
          },
          path: {
            ...FILE_PATH_SCHEMA,
            description:
              "Directory to list (defaults to the working directory). Use an absolute, ~/, or relative path (on the same device).",
          },
        },
        type: "object",
      },
      source: "builtin",
      category: "readonly",
      annotations: { readOnlyHint: true },
      async execute(params, context): Promise<ToolExecutionResult> {
        const inputPath = getOptionalStringParam(params, "path") ?? ".";
        const ignore = new Set(getStringArrayParam(params, "ignore"));
        const limit = getNumberParam(params, "limit", {
          defaultValue: DEFAULT_SEARCH_LIMIT,
          integer: true,
          min: 1,
        });
        const environment = requireEnvironment(context);
        const resolvedPath =
          await environment.resolvePathForExisting(inputPath);
        const filter = await searchFilter(environment, resolvedPath);
        const entries = await environment.fs.readdir(resolvedPath);
        const allowed = entries.filter(
          (entry) =>
            !filter.excludeNames.includes(
              filter.caseSensitive ? entry.name : entry.name.toLowerCase(),
            ) &&
            !filter.excludeTrees.some((tree) =>
              containsOrEqualPath(
                tree,
                pathFor(environment.fs.paths).join(resolvedPath, entry.name),
                environment.fs.paths,
              ),
            ),
        );
        const visible = allowed
          .filter(
            (entry) =>
              !ignore.has(entry.name) &&
              !(context.spillExempt && entry.isSymbolicLink()),
          )
          .filter(
            (entry) => ![".git", "node_modules", "dist"].includes(entry.name),
          )
          .sort((first, second) => first.name.localeCompare(second.name));
        const lines = visible.slice(0, limit).map((entry) => {
          return entry.isDirectory() ? `${entry.name}/` : entry.name;
        });
        const truncated = visible.length > limit;
        if (truncated) {
          lines.push(`... (${String(visible.length - limit)} more entries)`);
        }

        const restricted =
          filter.restricted || allowed.length !== entries.length;
        const acquired = lines.length
          ? lines.join("\n")
          : entries.skipped || entries.length || restricted
            ? "No visible entries."
            : "Directory is empty.";
        return persistDisplayedOutput({
          context,
          content: acquired,
          notice:
            (restricted ? "\nRestricted search scope." : "") +
            (entries.skipped
              ? "\nListing incomplete: some entries could not be represented."
              : ""),
          metadata: (displayLimited) => ({
            count: Math.min(visible.length, limit),
            restricted,
            scanComplete: !entries.skipped,
            truncated,
            displayLimited: displayLimited || truncated,
          }),
        });
      },
    },
    "tree",
    options,
  );
}
