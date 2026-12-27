import type { UiToolCall, UiToolResult } from "ohbaby-sdk";
import { truncateAnsi, visibleWidth } from "../../../render/wrap.js";
import {
  lookupKind,
  type LookupKind,
} from "../../../store/transcript-layout.js";
import type { Theme } from "../../../theme/index.js";
import type { RenderedTextSegment } from "../message-row.js";
import { toolLimits } from "./tool-display.js";
import { toolMarker, type ToolMarker } from "./tool-marker.js";

export interface GroupedTool {
  readonly call: UiToolCall;
  readonly result?: UiToolResult;
}

/** How a title words each kind, in its fixed order. */
const WORDING: readonly {
  readonly kind: LookupKind;
  readonly doing: string;
  readonly done: string;
  readonly one: string;
  readonly many: string;
}[] = [
  { kind: "read", doing: "reading", done: "read", one: "file", many: "files" },
  {
    kind: "list",
    doing: "listing",
    done: "listed",
    one: "directory",
    many: "directories",
  },
  {
    kind: "search",
    doing: "searching",
    done: "searched",
    one: "pattern",
    many: "patterns",
  },
  {
    kind: "webSearch",
    doing: "running",
    done: "ran",
    one: "web search",
    many: "web searches",
  },
  {
    kind: "webFetch",
    doing: "fetching",
    done: "fetched",
    one: "page",
    many: "pages",
  },
];

/**
 * One sentence for a group of lookups: `✓ Read 5 files, searched 2 patterns ·
 * 1 failed`. While the group is open it reads `● Reading …`, also between its
 * calls, so the title does not flicker as each one starts and ends.
 */
export function renderToolGroup(
  tools: readonly GroupedTool[],
  width: number,
  theme: Theme,
  open: boolean,
): {
  readonly marker: ToolMarker;
  readonly segments: readonly RenderedTextSegment[];
} {
  const phrases = WORDING.flatMap(({ kind, doing, done, one, many }) => {
    const calls = tools.filter(({ call }) => lookupKind(call.name) === kind);
    if (calls.length === 0) return [];
    const count =
      kind === "read" ? new Set(calls.map(readTarget)).size : calls.length;
    return `${open ? doing : done} ${String(count)} ${count === 1 ? one : many}`;
  });
  const text = phrases.join(", ");
  const sentence = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

  const markers = tools.map(({ call, result }) =>
    toolMarker(call, result, theme),
  );
  const stopped = tools.filter((_, index) => markers[index].symbol === "✗");
  const cancelled = stopped.filter(
    ({ call, result }) =>
      (result?.execution ?? call.execution)?.outcome === "cancelled",
  ).length;
  const failed = stopped.length - cancelled;
  const limits = toolLimits(tools.map((tool) => tool.result));
  return {
    marker: open
      ? openMarker(tools, theme)
      : (markers.find(({ symbol }) => symbol === "✓") ??
        markers[markers.length - 1]),
    segments: joinTitle(
      [
        ...sentence.split(/(?<=,) /u).map((phrase) => ({
          color: theme.tool.read,
          separator: " ",
          text: phrase,
        })),
        ...(failed > 0
          ? [
              {
                color: theme.tool.failed,
                separator: " · ",
                text: `${String(failed)} failed`,
              },
            ]
          : []),
        ...(cancelled > 0
          ? [
              {
                color: theme.text.dim,
                separator: " · ",
                text: `${String(cancelled)} cancelled`,
              },
            ]
          : []),
        ...(limits
          ? [{ color: theme.text.dim, separator: " · ", text: limits }]
          : []),
      ],
      width,
      theme,
    ),
  };
}

/** The approval dialog names the call; the title only says it is waiting. */
function openMarker(tools: readonly GroupedTool[], theme: Theme): ToolMarker {
  return tools.some(
    ({ call, result }) =>
      !result && call.execution?.phase === "awaiting-approval",
  )
    ? { color: theme.status.waiting, symbol: "○" }
    : { color: theme.status.accent, symbol: "●" };
}

/** Reading one file in several parts still counts as one file. */
function readTarget({ call }: GroupedTool): string {
  const path = call.input.file_path ?? call.input.path;
  return typeof path === "string" ? path : `call:${call.id}`;
}

/** Joins the parts of a title, starting a new row where one does not fit. */
function joinTitle(
  parts: readonly (RenderedTextSegment & { readonly separator: string })[],
  width: number,
  theme: Theme,
): RenderedTextSegment[] {
  const segments: RenderedTextSegment[] = [];
  let used = 0;
  for (const { separator, ...part } of parts) {
    const text = truncateAnsi(part.text, width);
    const columns = visibleWidth(text);
    if (used > 0 && used + separator.length + columns <= width) {
      segments.push({ color: theme.text.dim, text: separator });
      used += separator.length;
    } else if (used > 0) {
      segments.push({ color: undefined, text: "\n" });
      used = 0;
    }
    segments.push({ ...part, text });
    used += columns;
  }
  return segments;
}
