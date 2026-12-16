import type {
  UiForkSessionInput,
  UiRewindSessionInput,
  UiPreviewRewindInput,
  UiPreviewUndoRewindInput,
  UiUndoRewindInput,
} from "./client.js";

/** Cross-workspace session catalog served by the daemon's global routes. */

/** The next turn of a moved session must run in `targetDirectory`. */
export const SESSION_MOVED_ERROR_CODE = "SESSION_MOVED";

export const FORK_TARGET_INVALID_ERROR_CODE = "FORK_TARGET_INVALID";

export const REWIND_SKILL_UNAVAILABLE_ERROR_CODE = "REWIND_SKILL_UNAVAILABLE";
export const REWIND_TARGET_INVALID_ERROR_CODE = "REWIND_TARGET_INVALID";
export const REWIND_BEFORE_COMPACTION_ERROR_CODE = "REWIND_BEFORE_COMPACTION";

export const REWIND_CONFIRMATION_REQUIRED_ERROR_CODE =
  "REWIND_CONFIRMATION_REQUIRED";
export const REWIND_FILES_CONFLICT_ERROR_CODE = "REWIND_FILES_CONFLICT";
export const REWIND_UNDO_EXPIRED_ERROR_CODE = "REWIND_UNDO_EXPIRED";
export const REWIND_FILES_FAILED_ERROR_CODE = "REWIND_FILES_FAILED";

function invalidSessionInput(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** REST supplies the source in its path. RPC and in-process calls include it in the input. */
function parseSessionCommand(
  value: unknown,
  pathSessionId: string | undefined,
  fields: readonly string[],
  code: string,
): { sessionId: string; body: Record<string, unknown> } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return invalidSessionInput(code, "Session command input must be an object");
  const body = value as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (
      !fields.includes(key) &&
      !(key === "sessionId" && pathSessionId === undefined)
    )
      return invalidSessionInput(code, `Unknown session command field: ${key}`);
  }
  const sessionId = pathSessionId ?? body.sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim())
    return invalidSessionInput(code, "sessionId must be a nonempty string");
  return { sessionId, body };
}

export function parseForkSessionInput(
  value: unknown,
  pathSessionId?: string,
): UiForkSessionInput {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    ["runId"],
    FORK_TARGET_INVALID_ERROR_CODE,
  );
  if (body.runId === undefined) return { sessionId };
  if (typeof body.runId !== "string" || !body.runId.trim())
    return invalidSessionInput(
      FORK_TARGET_INVALID_ERROR_CODE,
      "runId must be a nonempty string",
    );
  return { sessionId, runId: body.runId };
}

export function parseRewindSessionInput(
  value: unknown,
  pathSessionId?: string,
): UiRewindSessionInput {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    ["promptId", "text", "files", "planHash", "confirmed"],
    REWIND_TARGET_INVALID_ERROR_CODE,
  );
  if (typeof body.promptId !== "string" || !body.promptId.trim())
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "promptId must be a nonempty string",
    );
  if (body.text !== undefined && typeof body.text !== "string")
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "text must be a string",
    );
  const input = {
    sessionId,
    promptId: body.promptId,
    ...(body.text === undefined ? {} : { text: body.text }),
  };
  if (
    body.files === undefined &&
    body.planHash === undefined &&
    body.confirmed === undefined
  )
    return input;
  if (
    (body.confirmed !== undefined && body.confirmed !== true) ||
    (body.files !== "restore" && body.files !== "force") ||
    typeof body.planHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(body.planHash)
  )
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "File rewind requires restore or force and the preview plan hash.",
    );
  return {
    ...input,
    files: body.files,
    planHash: body.planHash,
    ...(body.confirmed === true ? { confirmed: true } : {}),
  };
}

export function parsePreviewRewindInput(
  value: unknown,
  pathSessionId?: string,
): UiPreviewRewindInput {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    ["promptId"],
    REWIND_TARGET_INVALID_ERROR_CODE,
  );
  if (typeof body.promptId !== "string" || !body.promptId.trim())
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "promptId must be a nonempty string",
    );
  return { sessionId, promptId: body.promptId };
}

function parseUndoTarget(
  value: unknown,
  pathSessionId: string | undefined,
  fields: readonly string[],
): { sessionId: string; revision: number; body: Record<string, unknown> } {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    fields,
    REWIND_TARGET_INVALID_ERROR_CODE,
  );
  if (
    typeof body.revision !== "number" ||
    !Number.isSafeInteger(body.revision) ||
    body.revision < 1
  )
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "revision must be a positive integer",
    );
  return { sessionId, revision: body.revision, body };
}

export function parsePreviewUndoRewindInput(
  value: unknown,
  pathSessionId?: string,
): UiPreviewUndoRewindInput {
  const { sessionId, revision } = parseUndoTarget(value, pathSessionId, [
    "revision",
  ]);
  return { sessionId, revision };
}

export function parseUndoRewindInput(
  value: unknown,
  pathSessionId?: string,
): UiUndoRewindInput {
  const { sessionId, revision, body } = parseUndoTarget(value, pathSessionId, [
    "revision",
    "planHash",
    "confirmed",
  ]);
  if (body.planHash === undefined && body.confirmed === undefined)
    return { sessionId, revision };
  if (
    typeof body.planHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(body.planHash) ||
    body.confirmed !== true
  )
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "Undo confirmation requires a plan hash and explicit confirmation.",
    );
  return {
    sessionId,
    revision,
    planHash: body.planHash,
    confirmed: true,
  };
}

export const SIDE_CHAT_UNSUPPORTED_ERROR_CODE = "SIDE_CHAT_UNSUPPORTED";
export const SESSION_RUNNING_ERROR_CODE = "SESSION_RUNNING";
export const SESSION_NOT_ARCHIVED_ERROR_CODE = "SESSION_NOT_ARCHIVED";
export type UiGlobalSessionStatus = "active" | "archived";
export interface UiSessionArchiveImpact {
  readonly scratchFileCount: number;
}

export interface UiSessionDeleteResult {
  readonly deletedSessionIds: readonly string[];
}

export interface UiDefaultDirectory {
  /** Real working directory for sessions started without a workspace. */
  readonly directory: string;
}

export interface UiGlobalSession {
  /** Daemon-issued Files token for root sessions. */
  readonly fileGeneration?: string;
  readonly isSideChat?: boolean;
  readonly id: string;
  readonly title: string;
  readonly status: UiGlobalSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messageCount: number;
  /** Sidebar workspace; null means the session has no workspace. */
  readonly workspaceDirectory: string | null;
  /** Directory of the current or most recent turn. */
  readonly workingDirectory: string;
  /** Directory of the next turn after a workspace change. */
  readonly pendingWorkingDirectory?: string;
  /**
   * When the latest main turn that produced a result (success or error)
   * ended. A user stop does not count. Absent in search results.
   */
  readonly lastTurnEndedAt?: string;
}

export interface UiGlobalSessionPage {
  readonly sessions: readonly UiGlobalSession[];
  readonly nextCursor?: string;
}

export interface UiSessionSearchResult {
  readonly session: UiGlobalSession;
  readonly snippet?: string;
  readonly messageId?: string;
}

export interface UiSessionSearchPage {
  readonly results: readonly UiSessionSearchResult[];
  readonly nextCursor?: string;
}

/** A directory selects a workspace; null removes the session from its workspace. */
export interface UiSessionWorkspaceUpdate {
  readonly workspaceDirectory: string | null;
}

/** Longest title a user may give a session. */
export const SESSION_TITLE_MAX_LENGTH = 120;

/** Trims a typed title and joins runs of whitespace, newlines included, into one space. */
export function normalizeSessionTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** Directory a client should send the session's next request to. */
export function globalSessionRequestDirectory(
  session: UiGlobalSession,
): string {
  return session.pendingWorkingDirectory ?? session.workingDirectory;
}
