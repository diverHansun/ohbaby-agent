import { setImmediate } from "node:timers/promises";
import { userPartText } from "../../core/context/user-trail.js";
import {
  knownModelOutputFileNotices,
  recordedOutputFile,
} from "../../core/context/tool-metadata-projection.js";
import { createDatabaseMessageStore } from "../../core/message/database-store.js";
import {
  isContextSummaryPart,
  SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX,
} from "../../core/message/origin.js";
import type {
  MessageWithParts,
  TextPart,
  ToolPart,
} from "../../core/message/types.js";
import {
  runWriteTransaction,
  type DatabaseConnection,
} from "../database/index.js";
import { splitSearchKeywords } from "./global-query.js";
import {
  NOT_RETRIED,
  SEARCH_EXCLUDED_PART_KINDS,
} from "./search-visibility.js";

const SUMMARY =
  "p.type = 'text' AND json_extract(p.data, '$.metadata.kind') = 'context-summary'";
const LIVE_MAIN =
  "m.session_id = ? AND m.context_scope_id IS NULL AND m.rewound_at IS NULL";
const excludedKinds = SEARCH_EXCLUDED_PART_KINDS.map(
  (kind) => "'" + kind + "'",
).join(", ");
// Mirror only userPartText's nonblank check here. Projection still calls
// userPartText for the original wording, never the generated image notes.
// ECMAScript WhiteSpace and LineTerminator code points used by String.trim().
const whitespace =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const displayText = "p.data ->> '$.metadata.displayText'";
const partText = "p.data ->> '$.text'";
const visibleText = `CASE
  WHEN m.role != 'user' OR (${SUMMARY}) THEN ${partText}
  WHEN COALESCE(p.data ->> '$.metadata.skillMarker', 0) NOT IN (0, '')
    THEN CASE WHEN json_type(p.data, '$.metadata.displayText') = 'text' THEN ${displayText} END
  WHEN json_type(p.data, '$.metadata.skillUsage') = 'object'
    THEN CASE WHEN p.data ->> '$.metadata.skillUsage.source' = 'slash'
      AND json_type(p.data, '$.metadata.skillUsage.name') = 'text'
      AND trim(${partText}, ${whitespace}) != ''
      THEN p.data ->> '$.metadata.skillUsage.name' END
  WHEN json_type(p.data, '$.metadata.displayText') = 'text'
    THEN CASE WHEN json_array_length(p.data, '$.media') > 0 THEN ${displayText} END
  ELSE ${partText}
END`;

// Shared by catch-up, both search branches, hit counts, and the read window.
const compactedScope = `${LIVE_MAIN}
  AND m.role IN ('user', 'assistant')
  AND COALESCE(json_extract(m.data, '$.runtimeInput.kind'), 'user-steer') = 'user-steer'
  AND substr(m.id, 1, length(?)) != ?
  AND ${NOT_RETRIED}
  AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id AND (
    p.type = 'tool' OR (
      p.type = 'text'
      AND COALESCE(json_extract(p.data, '$.ignored'), 0) = 0
      AND ((${SUMMARY}) OR (
        COALESCE(json_extract(p.data, '$.synthetic'), 0) = 0
        AND COALESCE(json_extract(p.data, '$.metadata.kind'), '') NOT IN (${excludedKinds})
      ))
      AND trim(${visibleText}, ${whitespace}) != ''
    )
  ))
  AND NOT EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id
    AND json_extract(p.data, '$.time.compacted') IS NULL)`;

function scopeParams(sessionId: string): [string, string, string] {
  return [
    sessionId,
    SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX,
    SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX,
  ];
}

const summaries = `FROM message m WHERE ${LIVE_MAIN}
  AND EXISTS (SELECT 1 FROM part p WHERE p.message_id = m.id AND ${SUMMARY})`;

export function countCompactions(
  db: DatabaseConnection,
  sessionId: string,
): number {
  return (
    db
      .prepare<{ count: number }>(`SELECT count(*) AS count ${summaries}`)
      .get(sessionId)?.count ?? 0
  );
}

export function historyText(
  part: TextPart,
  role: MessageWithParts["info"]["role"],
): string | undefined {
  if (part.ignored) return undefined;
  if (isContextSummaryPart(part)) return part.text;
  if (
    part.synthetic ||
    SEARCH_EXCLUDED_PART_KINDS.includes(String(part.metadata?.kind))
  )
    return undefined;
  return role === "user" ? userPartText(part) : part.text;
}

const columns = [
  "user_text",
  "assistant_text",
  "tool_text",
  "summary_text",
] as const;
type HistoryColumn = (typeof columns)[number];

// Older stored tool parts need not have the input field expected by today's type.
function stringifyHistoryToolInput(
  input: ToolPart["state"]["input"] | null | undefined,
): string {
  return JSON.stringify(input ?? {});
}

function projectMessage(message: MessageWithParts): string[] {
  const text: Record<HistoryColumn, string[]> = {
    user_text: [],
    assistant_text: [],
    tool_text: [],
    summary_text: [],
  };
  for (const part of message.parts) {
    if (part.type === "tool" && part.tool !== "history") {
      text.tool_text.push(
        part.tool + " " + stringifyHistoryToolInput(part.state.input),
      );
    } else if (part.type === "text") {
      const body = historyText(part, message.info.role);
      if (body?.trim()) {
        const column = isContextSummaryPart(part)
          ? "summary_text"
          : message.info.role === "user"
            ? "user_text"
            : "assistant_text";
        text[column].push(body);
      }
    }
  }
  return columns.map((column) => text[column].join("\n"));
}

const INDEX_BATCH = 100;
async function catchUpIndex(
  db: DatabaseConnection,
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const missing = db
    .prepare<{ id: string }>(
      `SELECT m.id FROM message m
    WHERE ${compactedScope} AND m.id NOT IN (SELECT message_id FROM history_doc WHERE session_id = ?)
    ORDER BY m.created_at, m.id`,
    )
    .all(...scopeParams(sessionId), sessionId);
  const store = createDatabaseMessageStore({ db });
  for (let offset = 0; offset < missing.length; offset += INDEX_BATCH) {
    signal?.throwIfAborted();
    const batch = await store.listByIds(
      sessionId,
      missing.slice(offset, offset + INDEX_BATCH).map(({ id }) => id),
    );
    const rows = batch.map((message) => ({
      id: message.info.id,
      text: projectMessage(message),
    }));
    signal?.throwIfAborted();
    if (rows.length)
      await runWriteTransaction(db, (tx) => {
        const insert =
          tx.prepare(`INSERT INTO history_doc (session_id, message_id, ${columns.join(", ")})
        SELECT ?, ?, ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM message WHERE id = ? AND session_id = ?)
        ON CONFLICT(message_id) DO NOTHING`);
        for (const { id, text } of rows)
          insert.run(sessionId, id, ...text, id, sessionId);
      });
    // Let other work (including cancellation) through between short writes.
    if (offset + INDEX_BATCH < missing.length) await setImmediate();
  }
  signal?.throwIfAborted();
}

export const MAX_HISTORY_KEYWORDS = 8;

function likePattern(term: string): string {
  return "%" + term.replace(/[\\%_]/gu, (char) => "\\" + char) + "%";
}

const termLike =
  "(" +
  columns.map((column) => `d.${column} LIKE ? ESCAPE '\\'`).join(" OR ") +
  ")";

function likeBindings(keywords: readonly string[]): string[] {
  return keywords.flatMap((term) => columns.map(() => likePattern(term)));
}

function searchSnippet(row: SearchRow, keywords: readonly string[]): string {
  for (const keyword of keywords) {
    const term = new RegExp(
      keyword.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
      "iu",
    );
    for (const column of columns) {
      const text = row[column] ?? "";
      const match = term.exec(text);
      if (match) {
        const before = Array.from(text.slice(0, match.index));
        const after = Array.from(text.slice(match.index + match[0].length));
        return (
          (before.length > 120 ? "…" : "") +
          before.slice(-120).join("") +
          match[0] +
          after.slice(0, 120).join("") +
          (after.length > 120 ? "…" : "")
        );
      }
    }
  }
  return "";
}

interface SearchRow extends Record<HistoryColumn, string | null> {
  id: string;
  created_at: number;
  role: string;
}

interface HistoryHit {
  id: string;
  createdAt: number;
  type: string;
  snippet: string;
  failedTools: string[];
}

interface SearchResult {
  hits: HistoryHit[];
  message?: string;
}

function summaryNumbers(
  db: DatabaseConnection,
  sessionId: string,
): Map<string, number> {
  return new Map(
    db
      .prepare<{ id: string }>(
        `SELECT m.id ${summaries} ORDER BY m.created_at, m.id`,
      )
      .all(sessionId)
      .map(({ id }, index) => [id, index + 1]),
  );
}

export async function searchHistory(
  db: DatabaseConnection,
  input: {
    sessionId: string;
    query: string;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<SearchResult> {
  const { sessionId, query, limit = 5, signal } = input;
  const keywords = splitSearchKeywords(query);
  if (keywords.length > MAX_HISTORY_KEYWORDS)
    return {
      hits: [],
      message: `Search accepts at most ${String(MAX_HISTORY_KEYWORDS)} keywords.`,
    };
  if (!keywords.length || query.includes("\0"))
    return {
      hits: [],
      message: "Search requires a non-empty query without NUL characters.",
    };
  await catchUpIndex(db, sessionId, signal);
  const fts = keywords.every((word) => Array.from(word).length >= 3);
  const joinMessage = " CROSS JOIN message m ON m.id = d.message_id";
  const documents = "history_doc d" + joinMessage;
  // Drive MATCH from FTS, and LIKE from the session's indexed document range.
  const from = fts
    ? "history_fts CROSS JOIN history_doc d ON d.id = history_fts.rowid" +
      joinMessage
    : documents;
  const predicate = fts
    ? "history_fts MATCH ?"
    : keywords.map(() => termLike).join(" AND ");
  const match = fts
    ? [
        keywords
          .map((word) => '"' + word.replaceAll('"', '""') + '"')
          .join(" AND "),
      ]
    : likeBindings(keywords);
  const rows = db
    .prepare<SearchRow>(
      `
    SELECT m.id, m.role, m.created_at, ${columns.map((column) => "d." + column).join(", ")}
    FROM ${from} WHERE d.session_id = ? AND ${compactedScope} AND ${predicate}
    ORDER BY ${fts ? "bm25(history_fts, 1.5, 1.0, 0.5, 1.0), " : ""}m.created_at DESC, m.id DESC
    LIMIT ?`,
    )
    .all(sessionId, ...scopeParams(sessionId), ...match, limit);

  if (!rows.length && keywords.length >= 2) {
    const counts = db
      .prepare<Record<string, number>>(
        `SELECT ${keywords
          .map(
            (_, i) =>
              `count(CASE WHEN ${termLike} THEN 1 END) AS n${String(i)}`,
          )
          .join(", ")}
      FROM ${documents} WHERE d.session_id = ? AND ${compactedScope}`,
      )
      .get(...likeBindings(keywords), sessionId, ...scopeParams(sessionId));
    const frequencies = keywords.map(
      (term, i) => `${term} ${String(counts?.["n" + String(i)] ?? 0)}`,
    );
    return {
      hits: [],
      message: `No message matches all ${String(keywords.length)} words. Matches per word: ${frequencies.join(", ")}. (Tool outputs are not searchable.)`,
    };
  }
  const numbered = rows.some((row) => row.summary_text)
    ? summaryNumbers(db, sessionId)
    : undefined;
  const messages = await createDatabaseMessageStore({ db }).listByIds(
    sessionId,
    rows.map(({ id }) => id),
  );
  const byId = new Map(messages.map((message) => [message.info.id, message]));
  const hits = rows.flatMap((row) => {
    const message = byId.get(row.id);
    if (!message) return [];
    const number = numbered?.get(row.id);
    const failedTools = message.parts.flatMap((part) =>
      part.type === "tool" && historyToolStatus(part) === "error"
        ? [formatHistoryToolLine(part)]
        : [],
    );
    return [
      {
        id: row.id,
        createdAt: row.created_at,
        snippet: searchSnippet(row, keywords),
        failedTools,
        type:
          number !== undefined
            ? "summary #" + String(number)
            : row.role === "user"
              ? "user"
              : row.assistant_text
                ? "assistant"
                : "tool",
      },
    ];
  });
  return { hits };
}

function historyToolStatus(part: ToolPart): string {
  const { state } = part;
  const outcome = part.metadata?.execution?.outcome;
  const exitCode = "metadata" in state ? state.metadata?.exitCode : undefined;
  if (
    outcome === "error" ||
    outcome === "timed-out" ||
    state.status === "error" ||
    (part.tool === "bash" && typeof exitCode === "number" && exitCode !== 0)
  )
    return "error";
  const status = outcome ?? state.status;
  if (status === "cancelled") return "aborted";
  if (status === "completed" || status === "success") return "ok";
  if (status === "pending" || status === "running") return "interrupted";
  return status;
}

function errorHeadline(part: ToolPart): string {
  const { state } = part;
  let headline = "";
  if (state.status === "error") {
    let error = state.error;
    try {
      const envelope = JSON.parse(error) as {
        error?: { message?: unknown };
      } | null;
      if (typeof envelope?.error?.message === "string")
        error = envelope.error.message;
    } catch {
      /* Legacy errors are stored as plain text. */
    }
    headline = error.split(/\r?\n/u, 1)[0].trim();
  } else if (state.status === "completed") {
    const file = recordedOutputFile(state.metadata?.outputFile);
    let output = state.output.trimEnd();
    // The stored shell preview can end with a host receipt, not a shell line.
    const notice =
      file &&
      knownModelOutputFileNotices(file).find(
        (value) => output === value || output.endsWith("\n\n" + value),
      );
    if (notice) output = output.slice(0, -notice.length).trimEnd();
    const line = output.split(/\r?\n/u).at(-1)?.trim() ?? "";
    const exitCode = state.metadata?.exitCode;
    headline =
      typeof exitCode === "number"
        ? "exit " + String(exitCode) + (line ? " · " + line : "")
        : line;
  }
  return part.metadata?.execution?.outcome === "timed-out"
    ? "timed out" + (headline ? " · " + headline : "")
    : headline;
}

export function formatHistoryToolLine(part: ToolPart, full = false): string {
  const input = stringifyHistoryToolInput(part.state.input);
  const args = full ? input : Array.from(input).slice(0, 120).join("");
  const status = historyToolStatus(part);
  const headline =
    status === "error"
      ? Array.from(errorHeadline(part)).slice(0, 100).join("")
      : "";
  const file =
    "metadata" in part.state
      ? recordedOutputFile(part.state.metadata?.outputFile)
      : undefined;
  const saved = file && file.status !== "unavailable" ? " [saved]" : "";
  return `  ${part.tool}(${args}) → ${status}${headline ? ": " + headline : ""}${saved}`;
}

type ReadDirection = "around" | "before" | "after";

interface ReadPage {
  messages: { message: MessageWithParts; summaryNumber?: number }[];
  start: number;
  end: number;
  total: number;
  older?: string;
  newer?: string;
  invalidAnchor: boolean;
}

export async function readHistory(
  db: DatabaseConnection,
  input: {
    sessionId: string;
    anchor?: string;
    direction?: ReadDirection;
    limit?: number;
    full?: boolean;
  },
): Promise<ReadPage> {
  const { sessionId, anchor, direction = "around", full } = input;
  const limit = full ? 1 : (input.limit ?? 7);
  // Bounds refer to inclusive, one-based positions in the visible window.
  const start =
    anchor === undefined
      ? direction === "after"
        ? "1"
        : "max(1, total - size + 1)"
      : full
        ? "pos"
        : direction === "after"
          ? "pos + 1"
          : direction === "before"
            ? "max(1, pos - size)"
            : "max(1, min(pos - CAST(size / 2 AS INTEGER), total - size + 1))";
  const end =
    anchor !== undefined && !full && direction === "before"
      ? "pos - 1"
      : "first + size - 1";
  const rows = db
    .prepare<{
      id: string | null;
      position: number | null;
      total: number;
      pos: number | null;
    }>(
      `
    WITH ranked AS (
      SELECT m.id, ROW_NUMBER() OVER (ORDER BY m.created_at, m.id) AS position, COUNT(*) OVER () AS total
      FROM message m WHERE ${compactedScope}
    )
    SELECT r.id, r.position, bounds.total, bounds.pos
    FROM (
      SELECT *, ${start} AS first FROM (
        SELECT (SELECT position FROM ranked WHERE id = ?) AS pos,
          COALESCE((SELECT total FROM ranked LIMIT 1), 0) AS total, ? AS size
      )
    ) bounds
    LEFT JOIN ranked r ON r.position BETWEEN bounds.first AND ${end}
    ORDER BY r.position`,
    )
    .all(...scopeParams(sessionId), anchor ?? null, limit);
  const selected = rows.flatMap(({ id }) => (id === null ? [] : [id]));
  const messages = await createDatabaseMessageStore({ db }).listByIds(
    sessionId,
    selected,
  );
  const numbers = messages.some(({ parts }) => parts.some(isContextSummaryPart))
    ? summaryNumbers(db, sessionId)
    : undefined;
  const first = rows[0].position ?? 0;
  const last = rows[rows.length - 1].position ?? 0;
  const total = rows[0].total;
  return {
    messages: messages.map((message) => ({
      message,
      summaryNumber: numbers?.get(message.info.id),
    })),
    start: first,
    end: last,
    total,
    older: first > 1 ? selected[0] : undefined,
    newer: last > 0 && last < total ? selected.at(-1) : undefined,
    invalidAnchor: anchor !== undefined && rows[0].pos === null,
  };
}
