import {
  getDatabase,
  runWriteTransaction,
  schema,
  type DatabaseConnection,
} from "../database/index.js";
import {
  readSessionRow,
  listSessionRows,
  type SessionRow,
} from "./database-store.js";
import {
  isOwnerProcessAlive,
  isValidOwnerPid,
} from "../../utils/process-owner.js";
import {
  NOT_RETRIED,
  SEARCH_MESSAGE,
  SEARCH_PART,
  SEARCH_TEXT,
} from "./search-visibility.js";
import type { Session } from "./types.js";

/** Cross-project reads of root sessions. Callers own authorization. */

export const GLOBAL_SESSION_PAGE_DEFAULT_LIMIT = 100;
export const GLOBAL_SESSION_PAGE_MAX_LIMIT = 500;

export class InvalidGlobalSessionCursorError extends Error {
  readonly code = "INVALID_CURSOR";

  constructor() {
    super("Session cursor is invalid");
    this.name = "InvalidGlobalSessionCursorError";
  }
}

export interface GlobalSessionPageInput {
  readonly limit?: number;
  readonly cursor?: string;
  readonly status?: "active" | "archived";
}

/** A listed root session, with the state of its main turns. */
export interface GlobalSession extends Session {
  /** Epoch ms of the latest main turn that succeeded or failed; a stop does not count. */
  readonly lastTurnEndedAt?: number;
  /** Set while a main turn runs in a live process, this one or another. */
  readonly running?: true;
  /** Set when `lastTurnEndedAt` is later than the turn end last seen in any client. */
  readonly unread?: true;
}

export interface GlobalSessionPage {
  readonly sessions: readonly GlobalSession[];
  readonly nextCursor?: string;
}

type SearchOrder = "desc" | "asc";

export interface SessionSearchHit {
  readonly session: Session;
  readonly snippet?: string;
  readonly messageId?: string;
}

export interface SessionSearchPage {
  readonly hits: readonly SessionSearchHit[];
  readonly nextCursor?: string;
}

interface Cursor {
  readonly updatedAt: number;
  readonly id: string;
}

const SNIPPET_LIMIT = 120;

export function normalizeGlobalSessionLimit(limit: number | undefined): number {
  if (limit === undefined) return GLOBAL_SESSION_PAGE_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  return Math.min(limit, GLOBAL_SESSION_PAGE_MAX_LIMIT);
}

function encodeCursor(
  cursor: Cursor & ({ group: number } | { order: SearchOrder }),
): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(
  value: string | undefined,
  order?: SearchOrder,
): Cursor | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (order === undefined
        ? "group" in parsed && Number.isInteger(parsed.group)
        : "order" in parsed && parsed.order === order) &&
      "updatedAt" in parsed &&
      "id" in parsed &&
      Number.isInteger(parsed.updatedAt) &&
      typeof parsed.id === "string"
    ) {
      return {
        updatedAt: parsed.updatedAt as number,
        id: parsed.id,
      };
    }
  } catch {
    // Fall through to the typed error.
  }
  throw new InvalidGlobalSessionCursorError();
}

export function getGlobalSession(
  sessionId: string,
  db: DatabaseConnection = getDatabase(),
): Session | null {
  return readSessionRow(db, sessionId);
}

/**
 * Hidden projects stay out of the normal list (search still finds them).
 * Matching is by project, not execution directory, so a session moved out
 * of a hidden project's directory stays listed.
 */
const NOT_IN_HIDDEN_WORKSPACE = `(workspace_directory IS NULL OR workspace_directory NOT IN (
  SELECT scope_key FROM ${schema.workspaceRegistry.tableName} WHERE visibility = 'hidden'
))`;

const runLedger = schema.runLedger.columns;

/**
 * Main turns only: subagent turns share the root session but carry a context
 * scope. `sessionId` is a column of the enclosing query, so it runs per row.
 */
function lastTurnEndedAtSql(sessionId: string): string {
  return `(SELECT MAX(r.${runLedger.endedAt}) FROM ${schema.runLedger.tableName} r
  WHERE r.${runLedger.sessionId} = ${sessionId}
    AND r.${runLedger.contextScopeId} IS NULL
    AND r.${runLedger.status} IN ('succeeded', 'failed'))`;
}

type ListedRow = SessionRow & {
  readonly last_turn_ended_at: number | null;
  readonly seen_turn_ended_at: number | null;
};

/**
 * Records that replies up to `endedAt` (epoch ms) were seen. The mark never
 * moves back and never passes the latest turn's real end, so a late or wrong
 * report cannot hide a newer reply. An unknown session is ignored. Leaves
 * `updated_at` alone: reading a chat must not reorder the list.
 */
export function markSessionSeen(
  sessionId: string,
  endedAt: number,
  db: DatabaseConnection = getDatabase(),
): Promise<void> {
  const { tableName, columns } = schema.session;
  const seen = `MIN(?, ${lastTurnEndedAtSql(`${tableName}.${columns.id}`)})`;
  // Without a finished turn MIN is NULL, and the comparison skips the row.
  return runWriteTransaction(db, (tx) => {
    tx.prepare(
      `UPDATE ${tableName} SET ${columns.seenTurnEndedAt} = ${seen}
         WHERE ${columns.id} = ? AND ${seen} > COALESCE(${columns.seenTurnEndedAt}, 0)`,
    ).run(endedAt, sessionId, endedAt);
  });
}

/**
 * Sessions with a main turn in progress. A crashed process leaves its runs
 * active until the session is next opened, so runs whose owner is dead or
 * unknown do not count.
 */
function runningSessionIds(db: DatabaseConnection): ReadonlySet<string> {
  const rows = db
    .prepare<{ session_id: string; owner_pid: number | null }>(
      `SELECT ${runLedger.sessionId} AS session_id, ${runLedger.ownerPid} AS owner_pid
         FROM ${schema.runLedger.tableName}
         WHERE ${runLedger.status} IN ('pending', 'running')
           AND ${runLedger.contextScopeId} IS NULL`,
    )
    .all();
  return new Set(
    rows
      .filter(
        ({ owner_pid }) =>
          isValidOwnerPid(owner_pid) && isOwnerProcessAlive(owner_pid),
      )
      .map((row) => row.session_id),
  );
}

function rowToGlobalSession(
  session: Session,
  row: ListedRow,
  running: ReadonlySet<string>,
): GlobalSession {
  return {
    ...session,
    ...(typeof row.last_turn_ended_at === "number"
      ? { lastTurnEndedAt: row.last_turn_ended_at }
      : {}),
    ...(running.has(session.id) ? { running: true } : {}),
    ...((row.last_turn_ended_at ?? 0) > (row.seen_turn_ended_at ?? 0)
      ? { unread: true }
      : {}),
  };
}

/** Root sessions of the requested status, newest first. */
export function listGlobalSessions(
  input: GlobalSessionPageInput = {},
  db: DatabaseConnection = getDatabase(),
): GlobalSessionPage {
  const limit = normalizeGlobalSessionLimit(input.limit);
  const cursor = decodeCursor(input.cursor);
  const status = input.status ?? "active";
  const running = runningSessionIds(db);
  const query = db.prepare<ListedRow>(
    // The page is cut first so the turn end time is read for its rows only.
    `SELECT page.*, ${lastTurnEndedAtSql("page.id")} AS last_turn_ended_at
       FROM (
         SELECT * FROM ${schema.session.tableName}
         WHERE parent_id IS NULL AND json_extract(data, '$.sideChat') IS NULL AND status = ?
           ${status === "active" ? `AND ${NOT_IN_HIDDEN_WORKSPACE}` : ""}
           AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND id < ?))
         ORDER BY updated_at DESC, id DESC
         LIMIT ?
       ) AS page
       ORDER BY page.updated_at DESC, page.id DESC`,
  );
  const rows = listSessionRows(
    limit + 1,
    (size) =>
      query.all(
        status,
        cursor?.updatedAt ?? null,
        cursor?.updatedAt ?? null,
        cursor?.updatedAt ?? null,
        cursor?.id ?? null,
        size,
      ),
    (session, row) => rowToGlobalSession(session, row, running),
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sessions: page,
    ...(rows.length > limit && last
      ? {
          nextCursor: encodeCursor({
            group: 0,
            updatedAt: last.updatedAt,
            id: last.id,
          }),
        }
      : {}),
  };
}

/** Whitespace separates keywords; empty input means "no search". */
export function splitSearchKeywords(query: string): readonly string[] {
  return query
    .trim()
    .split(/\s+/u)
    .filter((keyword) => keyword !== "");
}

function likePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
}

function allKeywordsLike(column: string, count: number): string {
  return Array.from(
    { length: count },
    () => `${column} LIKE ? ESCAPE '\\'`,
  ).join(" AND ");
}

/** Matches SQLite's ASCII-only case folding used by LIKE. */
function foldAscii(value: string): string {
  return value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
}

export function buildSearchSnippet(
  text: string,
  keywords: readonly string[],
): string {
  const body = text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(body);
  if (chars.length <= SNIPPET_LIMIT) return body;
  const folded = foldAscii(body);
  const matches = keywords
    .map((word) => ({
      offset: folded.indexOf(foldAscii(word)),
      length: Array.from(word).length,
    }))
    .filter(({ offset }) => offset >= 0)
    .sort((a, b) => a.offset - b.offset);

  // Reserve the hits in reading order before spending remaining space on
  // context. Positions and the budget below are in Unicode code points.
  const windows: { start: number; end: number }[] = [];
  let used = 0;
  let offset = 0;
  let pos = 0;
  for (const match of matches) {
    pos += Array.from(body.slice(offset, match.offset)).length;
    offset = match.offset;
    const start = Math.max(0, pos - 15);
    const end = pos + match.length;
    const last = windows.at(-1);
    const overlaps = last !== undefined && last.end >= start;
    const extra = overlaps
      ? Math.max(0, end - last.end)
      : end - start + Number(start > 0);
    if (used + extra + Number(end < chars.length) > SNIPPET_LIMIT) {
      // A single long keyword takes precedence over surrounding context.
      if (!last) {
        const length = Math.min(match.length, SNIPPET_LIMIT);
        const prefix = pos > 0 && length < SNIPPET_LIMIT ? "…" : "";
        const suffix =
          end < chars.length && length + prefix.length < SNIPPET_LIMIT
            ? "…"
            : "";
        return prefix + chars.slice(pos, pos + length).join("") + suffix;
      }
      break;
    }
    if (overlaps) last.end = Math.max(last.end, end);
    else windows.push({ start, end });
    used += extra;
  }
  if (!windows.length) return chars.slice(0, SNIPPET_LIMIT - 1).join("") + "…";

  // Share the remaining context between excerpts. Filling a gap also frees
  // the character reserved for its ellipsis.
  let remaining =
    SNIPPET_LIMIT -
    used -
    Number(windows[windows.length - 1].end < chars.length);
  let snippet = "";
  for (const [i, window] of windows.entries()) {
    const boundary = windows[i + 1]?.start ?? chars.length;
    const extension = Math.min(
      boundary - window.end,
      Math.ceil(remaining / (windows.length - i)),
    );
    if (i === 0 && window.start > 0) snippet += "…";
    const end = window.end + extension;
    snippet += chars.slice(window.start, end).join("");
    if (end < boundary) snippet += "…";
    remaining -= extension;
    if (end === boundary && window.end < boundary) remaining++;
  }
  return snippet;
}

interface SearchRow extends SessionRow {
  readonly hit_message_id: string | null;
  readonly hit_text: string | null;
}

export function searchGlobalSessions(
  input: Pick<GlobalSessionPageInput, "cursor" | "limit"> & {
    readonly query: string;
    readonly order?: SearchOrder;
  },
  db: DatabaseConnection = getDatabase(),
): SessionSearchPage {
  const order = input.order ?? "desc";
  if (!(["asc", "desc"] as const).includes(order))
    throw new RangeError("order must be asc or desc");
  const cursor = decodeCursor(input.cursor, order);
  const keywords = splitSearchKeywords(input.query);
  if (keywords.length === 0) return { hits: [] };
  const limit = normalizeGlobalSessionLimit(input.limit);
  const patterns = keywords.map(likePattern);
  const query = db.prepare<SearchRow>(
    `WITH text_hits AS (
       SELECT p.message_id
       FROM ${schema.part.tableName} p
       WHERE ${SEARCH_PART}
       GROUP BY p.message_id
       HAVING ${keywords.map(() => `MAX(${SEARCH_TEXT} LIKE ? ESCAPE '\\')`).join(" AND ")}
     ), latest_hit AS (
       SELECT m.session_id, m.id,
              ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.created_at DESC, m.id DESC) AS rank
       FROM text_hits h JOIN ${schema.message.tableName} m ON m.id = h.message_id
       WHERE ${SEARCH_MESSAGE} AND ${NOT_RETRIED}
     )
     SELECT s.*, h.id AS hit_message_id, (
       SELECT group_concat(${SEARCH_TEXT}, char(10) ORDER BY
         COALESCE(json_extract(p.data, '$.metadata.sourceOrder'), p.order_index), p.order_index)
       FROM ${schema.part.tableName} p WHERE p.message_id = h.id AND ${SEARCH_PART}
     ) AS hit_text
     FROM ${schema.session.tableName} s
     LEFT JOIN latest_hit h ON h.session_id = s.id AND h.rank = 1
     WHERE s.parent_id IS NULL AND json_extract(s.data, '$.sideChat') IS NULL AND s.status = 'active'
       AND ((${allKeywordsLike("s.title", keywords.length)}) OR h.id IS NOT NULL)
       AND (? IS NULL OR (s.updated_at, s.id) ${order === "asc" ? ">" : "<"} (?, ?))
     ORDER BY s.updated_at ${order}, s.id ${order}
     LIMIT ?`,
  );
  const rows = listSessionRows(
    limit + 1,
    (size) =>
      query.all(
        ...patterns,
        ...patterns,
        cursor?.id ?? null,
        cursor?.updatedAt ?? null,
        cursor?.id ?? null,
        size,
      ),
    (session, row) => ({ session, row }),
  );
  const hits = rows.slice(0, limit).map(
    ({ session, row }): SessionSearchHit => ({
      session,
      ...(row.hit_message_id === null
        ? {}
        : {
            messageId: row.hit_message_id,
            snippet: buildSearchSnippet(row.hit_text ?? "", keywords),
          }),
    }),
  );
  const last = rows.length > limit ? hits.at(-1)?.session : undefined;
  return {
    hits,
    ...(last
      ? {
          nextCursor: encodeCursor({
            order,
            updatedAt: last.updatedAt,
            id: last.id,
          }),
        }
      : {}),
  };
}
