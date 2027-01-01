import type {
  UiForkSessionInput,
  UiMarkSessionSeenInput,
  UiRewindSessionInput,
  UiPreviewRewindInput,
  UiUndoRewindInput,
} from "./client.js";

/** Cross-workspace session catalog served by the daemon's global routes. */

/** The next turn of a moved session must run in `targetDirectory`. */
export const SESSION_MOVED_ERROR_CODE = "SESSION_MOVED";

export const FORK_TARGET_INVALID_ERROR_CODE = "FORK_TARGET_INVALID";

export const REWIND_SKILL_UNAVAILABLE_ERROR_CODE = "REWIND_SKILL_UNAVAILABLE";
export const REWIND_TARGET_INVALID_ERROR_CODE = "REWIND_TARGET_INVALID";
export const REWIND_BEFORE_COMPACTION_ERROR_CODE = "REWIND_BEFORE_COMPACTION";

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
    ["promptId", "text", "files", "planHash"],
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
  if (body.files === undefined && body.planHash === undefined) return input;
  if (
    (body.files !== "restore" && body.files !== "force") ||
    typeof body.planHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(body.planHash)
  )
    return invalidSessionInput(
      REWIND_TARGET_INVALID_ERROR_CODE,
      "File rewind requires restore or force and the preview plan hash.",
    );
  return { ...input, files: body.files, planHash: body.planHash };
}

/** REST and RPC share the error code: this input has no session-command errors. */
export function parseMarkSessionSeenInput(
  value: unknown,
  pathSessionId?: string,
): UiMarkSessionSeenInput {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    ["endedAt"],
    "INVALID_QUERY",
  );
  if (
    typeof body.endedAt !== "string" ||
    !Number.isFinite(Date.parse(body.endedAt))
  )
    return invalidSessionInput("INVALID_QUERY", "endedAt must be a date time");
  return { sessionId, endedAt: body.endedAt };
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

export function parseUndoRewindInput(
  value: unknown,
  pathSessionId?: string,
): UiUndoRewindInput {
  const { sessionId, body } = parseSessionCommand(
    value,
    pathSessionId,
    ["revision"],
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
  return { sessionId, revision: body.revision };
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
  readonly remoteWorkspace?: import("./ssh.js").UiRemoteWorkspace;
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
  readonly additionalWorkspaceDirectories?: readonly string[];
  /** Directory of the current or most recent turn. */
  readonly workingDirectory: string;
  /** Directory of the next turn after a workspace change. */
  readonly pendingWorkingDirectory?: string;
  /**
   * When the latest main turn that produced a result (success or error)
   * ended. A user stop does not count. Absent in search results.
   */
  readonly lastTurnEndedAt?: string;
  /** Set while a main turn is in progress. Absent in search results. */
  readonly running?: true;
  /**
   * Set when the reply that ended at `lastTurnEndedAt` has not been seen in
   * any client. Absent in search results.
   */
  readonly unread?: true;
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

export interface UiWorkspaceSelection {
  readonly terminalDraftId?: string;
  readonly ssh?: import("./ssh.js").UiSshSelection;
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories: readonly string[];
}

export function isUiWorkspaceSelection(
  value: unknown,
): value is UiWorkspaceSelection {
  if (!value || typeof value !== "object") return false;
  const input = value as Partial<UiWorkspaceSelection>;
  if (
    input.terminalDraftId !== undefined &&
    (typeof input.terminalDraftId !== "string" ||
      !input.terminalDraftId.trim() ||
      input.terminalDraftId.length > 128)
  )
    return false;
  if (input.ssh !== undefined) {
    const ssh = input.ssh as Partial<import("./ssh.js").UiSshSelection> | null;
    return (
      ssh !== null &&
      Object.keys(ssh).every((k) => k === "draftId" || k === "selections") &&
      Object.keys(input).every(
        (k) =>
          k === "workspaceDirectory" ||
          k === "additionalWorkspaceDirectories" ||
          k === "terminalDraftId" ||
          k === "ssh",
      ) &&
      typeof ssh.draftId === "string" &&
      !!ssh.draftId.trim() &&
      Array.isArray(ssh.selections) &&
      ssh.selections.length > 0 &&
      ssh.selections.every(
        (s: unknown) => typeof s === "string" && s.length > 0,
      ) &&
      input.workspaceDirectory === null &&
      Array.isArray(input.additionalWorkspaceDirectories) &&
      input.additionalWorkspaceDirectories.length === 0
    );
  }
  return (
    (input.workspaceDirectory === null ||
      typeof input.workspaceDirectory === "string") &&
    Array.isArray(input.additionalWorkspaceDirectories) &&
    input.additionalWorkspaceDirectories.every(
      (entry: unknown) => typeof entry === "string",
    )
  );
}

/** Omitting the additional list uses legacy Move semantics. An explicit list replaces it. */
export interface UiSessionWorkspaceUpdate {
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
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
