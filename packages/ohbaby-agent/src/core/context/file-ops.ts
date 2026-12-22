import path from "node:path";
import {
  isContextSummaryPart,
  type MessageWithParts,
  type ToolPart,
} from "../message/index.js";
import {
  FILE_PATH_TOOL_NAMES,
  HOST_FILE_OP_KEY,
} from "../tool-scheduler/constants.js";
import { isActivePart } from "./filters.js";
import { partitionSummary } from "./summary.js";

export const FILE_OPS_MAX_ENTRIES = 50;
export const FILE_OPS_MAX_BYTES = 8 * 1024;
const omission = "- ... and earlier files omitted";
type Kind = "read" | "modified";
export interface PersistedFileOps {
  readonly version: 1;
  readonly read: readonly string[];
  readonly modified: readonly string[];
  readonly readOmitted?: boolean;
  readonly modifiedOmitted?: boolean;
  readonly renderedOmitted?: boolean;
}
interface FileOpsSummary {
  readonly fileOps: PersistedFileOps;
  readonly renderedText: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validPath(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}
function fileFact(part: ToolPart): { kind: Kind; path: string } | undefined {
  const { state } = part;
  if (
    state.status !== "completed" ||
    state.input.dry_run === true ||
    state.metadata?.dryRun === true
  )
    return;
  const fact = state.metadata?.[HOST_FILE_OP_KEY];
  if (fact !== undefined) {
    if (
      record(fact) &&
      fact.version === 1 &&
      (fact.kind === "read" || fact.kind === "modified") &&
      validPath(fact.path)
    )
      return {
        kind: fact.kind,
        path: validPath(fact.fsId)
          ? "[" + fact.fsId + "] " + fact.path
          : fact.path,
      };
    return;
  }
  if (!FILE_PATH_TOOL_NAMES.has(part.tool)) return;
  const recorded = state.metadata?.path;
  const file = validPath(recorded) ? recorded : state.input.file_path;
  if (!validPath(file)) return;
  return {
    kind: part.tool === "read" ? "read" : "modified",
    path: path.normalize(file),
  };
}

function line(file: string): string {
  return (
    "- " +
    file
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n")
  );
}
function block(kind: Kind, paths: readonly string[], omitted: boolean): string {
  if (!paths.length && !omitted) return "";
  // Count the paragraph separator as part of the suffix's byte budget.
  return [
    "",
    "",
    "<" + kind + "-files>",
    ...paths.map(line),
    ...(omitted ? [omission] : []),
    "</" + kind + "-files>",
  ].join("\n");
}

// The source is already bounded at 8 KiB. Keep that recoverable baseline if even
// the omission markers cannot be displayed in this particular request.
function fitFileOps(
  source: PersistedFileOps,
  maxBytes: number,
): FileOpsSummary {
  const read = [...source.read];
  const modified = [...source.modified];
  let readOmitted = source.readOmitted === true;
  let modifiedOmitted = source.modifiedOmitted === true;
  const render = (): string =>
    block("read", read, readOmitted) +
    block("modified", modified, modifiedOmitted);
  let renderedText = render();
  let bytes = Buffer.byteLength(renderedText);
  if (bytes > maxBytes) {
    // Removing a line saves its UTF-8 bytes and newline. The first removal in
    // each block also adds the omission line; thereafter its tags stay present.
    const trimTail = (paths: string[], omitted: boolean): boolean => {
      while (bytes > maxBytes && paths.length) {
        bytes -= Buffer.byteLength(line(paths[paths.length - 1])) + 1;
        paths.pop();
        if (!omitted) bytes += Buffer.byteLength(omission) + 1;
        omitted = true;
      }
      return omitted;
    };
    readOmitted = trimTail(read, readOmitted);
    modifiedOmitted = trimTail(modified, modifiedOmitted);
    if (bytes > maxBytes)
      return {
        fileOps: { ...source, renderedOmitted: true },
        renderedText: "",
      };
    renderedText = render();
  }
  return {
    fileOps: {
      version: 1,
      read,
      modified,
      ...(readOmitted && { readOmitted }),
      ...(modifiedOmitted && { modifiedOmitted }),
    },
    renderedText,
  };
}

export function extractFileOps(
  history: readonly MessageWithParts[],
  options: { readonly maxEntries?: number; readonly maxBytes?: number } = {},
): FileOpsSummary {
  const read = new Map<string, string>();
  const modified = new Map<string, string>();
  const omitted = { read: false, modified: false };
  function remember(kind: Kind, file: string): void {
    // Preserve spelling for display. Drive and UNC paths can survive a move to another host.
    const windows =
      process.platform === "win32" || /^(?:[a-z]:[\\/]|\\\\)/iu.test(file);
    const key = windows ? path.win32.normalize(file).toLowerCase() : file;
    if (kind === "read" && modified.has(key)) return;
    read.delete(key);
    const items = kind === "read" ? read : modified;
    items.delete(key);
    items.set(key, file);
  }
  const { summaries, nonSummary } = partitionSummary(history);
  for (const message of summaries) {
    for (const part of message.parts) {
      if (!isActivePart(part) || !isContextSummaryPart(part)) continue;
      const prior = part.metadata?.fileOps;
      if (!record(prior) || prior.version !== 1) continue;
      for (const kind of ["read", "modified"] as const) {
        omitted[kind] ||= prior[kind + "Omitted"] === true;
        const paths = prior[kind];
        if (Array.isArray(paths)) {
          for (let i = paths.length - 1; i >= 0; i--) {
            const file: unknown = paths[i];
            if (validPath(file)) remember(kind, file);
          }
        }
      }
    }
  }
  for (const message of nonSummary) {
    for (const part of message.parts) {
      if (part.type !== "tool" || !isActivePart(part)) continue;
      const fact = fileFact(part);
      if (fact) remember(fact.kind, fact.path);
    }
  }
  const maxEntries = Math.min(
    FILE_OPS_MAX_ENTRIES,
    Math.max(0, options.maxEntries ?? FILE_OPS_MAX_ENTRIES),
  );
  function newest(kind: Kind, entries: Map<string, string>): string[] {
    const paths: string[] = [];
    for (const file of [...entries.values()].reverse()) {
      if (paths.length >= maxEntries) {
        omitted[kind] = true;
        break;
      }
      if (
        file.length > FILE_OPS_MAX_BYTES ||
        Buffer.byteLength(block(kind, [file], false)) > FILE_OPS_MAX_BYTES
      ) {
        omitted[kind] = true;
      } else paths.push(file);
    }
    return paths;
  }
  const bounded = fitFileOps(
    {
      version: 1,
      read: newest("read", read),
      modified: newest("modified", modified),
      ...(omitted.read && { readOmitted: true }),
      ...(omitted.modified && { modifiedOmitted: true }),
    },
    FILE_OPS_MAX_BYTES,
  );
  return options.maxBytes !== undefined &&
    options.maxBytes < Buffer.byteLength(bounded.renderedText)
    ? fitFileOps(bounded.fileOps, Math.max(0, options.maxBytes))
    : bounded;
}
