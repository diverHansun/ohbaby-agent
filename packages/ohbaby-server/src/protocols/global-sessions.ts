import {
  REWIND_FILES_CONFLICT_ERROR_CODE,
  REWIND_UNDO_EXPIRED_ERROR_CODE,
  REWIND_FILES_FAILED_ERROR_CODE,
  FORK_TARGET_INVALID_ERROR_CODE,
  REWIND_TARGET_INVALID_ERROR_CODE,
  REWIND_SKILL_UNAVAILABLE_ERROR_CODE,
  REWIND_BEFORE_COMPACTION_ERROR_CODE,
  SESSION_OCCUPIED_ERROR_CODE,
} from "ohbaby-sdk";
import type {
  UiGlobalSession,
  UiGlobalSessionStatus,
  UiGlobalSessionPage,
  UiSessionSearchPage,
} from "ohbaby-sdk";
import type {
  SessionWorkspaceUpdate,
  GlobalSession,
  GlobalSessionPage,
  SessionSearchPage,
} from "ohbaby-agent";
import { remoteWorkspaceSummary } from "ohbaby-agent";

/** Wire format of the daemon's global session routes. */

/** Search hits are plain sessions, so they carry no turn end time, running or unread state. */
export function toUiGlobalSession(
  session: GlobalSession,
  fileGeneration?: string,
): UiGlobalSession {
  return {
    id: session.id,
    ...(session.remoteWorkspace && {
      remoteWorkspace: remoteWorkspaceSummary(session.remoteWorkspace),
    }),
    ...(fileGeneration === undefined ? {} : { fileGeneration }),
    ...(session.sideChat ? { isSideChat: true } : {}),
    title: session.title,
    status: session.status,
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt).toISOString(),
    messageCount: session.stats.messageCount,
    workspaceDirectory: session.workspaceDirectory ?? null,
    additionalWorkspaceDirectories:
      session.additionalWorkspaceDirectories ?? [],
    workingDirectory: session.workingDirectory,
    ...(session.pendingWorkingDirectory === undefined
      ? {}
      : { pendingWorkingDirectory: session.pendingWorkingDirectory }),
    ...(session.lastTurnEndedAt === undefined
      ? {}
      : { lastTurnEndedAt: new Date(session.lastTurnEndedAt).toISOString() }),
    ...(session.running ? { running: true } : {}),
    ...(session.unread ? { unread: true } : {}),
  };
}

export function toUiGlobalSessionPage(
  page: GlobalSessionPage,
  project: (session: GlobalSession) => UiGlobalSession,
): UiGlobalSessionPage {
  return {
    sessions: page.sessions.map(project),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

export function toUiSessionSearchPage(
  page: SessionSearchPage,
  project: (session: GlobalSession) => UiGlobalSession,
): UiSessionSearchPage {
  return {
    results: page.hits.map((hit) => ({
      session: project(hit.session),
      ...(hit.messageId === undefined
        ? {}
        : { messageId: hit.messageId, snippet: hit.snippet }),
    })),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

function invalid(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Absent means the default page size; anything else must be a positive integer. */
export function parseGlobalSessionLimit(
  value: string | undefined,
): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw invalid("INVALID_QUERY", "limit must be a positive integer");
  }
  return parsed;
}

export function parseSessionSearchOrder(
  value: string | undefined,
): "desc" | "asc" {
  if (value === undefined || value === "desc") return "desc";
  if (value === "asc") return value;
  throw invalid("INVALID_QUERY", "order must be desc or asc");
}

export function parseGlobalSessionStatus(
  value: string | undefined,
): UiGlobalSessionStatus {
  if (value === undefined) return "active";
  if (value === "active" || value === "archived") return value;
  throw invalid("INVALID_QUERY", "status must be active or archived");
}

/** A directory selects a workspace; an explicit null leaves the current one. */
export function parseSessionWorkspaceUpdate(
  body: unknown,
): SessionWorkspaceUpdate {
  const requested =
    typeof body === "object" && body !== null && "workspaceDirectory" in body
      ? body.workspaceDirectory
      : undefined;
  if (
    requested !== null &&
    (typeof requested !== "string" || requested.length === 0)
  ) {
    throw invalid(
      "INVALID_DIRECTORY",
      "workspaceDirectory must be a directory path or null",
    );
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "additionalWorkspaceDirectories" in body
  ) {
    const additional = body.additionalWorkspaceDirectories;
    if (
      !Array.isArray(additional) ||
      !additional.every(
        (item: unknown) => typeof item === "string" && item.length > 0,
      )
    ) {
      throw invalid(
        "INVALID_DIRECTORY",
        "additionalWorkspaceDirectories must be an array of directory paths",
      );
    }
    return {
      workspaceDirectory: requested,
      additionalWorkspaceDirectories: additional,
    };
  }
  return requested;
}

export function globalSessionErrorStatus(
  error: unknown,
): 400 | 404 | 409 | 500 {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  switch (code) {
    case REWIND_SKILL_UNAVAILABLE_ERROR_CODE:
    case REWIND_TARGET_INVALID_ERROR_CODE:
    case REWIND_BEFORE_COMPACTION_ERROR_CODE:
    case FORK_TARGET_INVALID_ERROR_CODE:
    case "INVALID_QUERY":
    case "INVALID_CURSOR":
    case "INVALID_DIRECTORY":
    case "DEFAULT_DIRECTORY_NOT_WORKSPACE":
    case "directory-required":
    case "directory-must-be-absolute":
    case "directory-unavailable":
    case "directory-not-directory":
      return 400;
    case "SESSION_NOT_FOUND":
      return 404;
    case REWIND_FILES_FAILED_ERROR_CODE:
      return 500;
    case REWIND_FILES_CONFLICT_ERROR_CODE:
    case REWIND_UNDO_EXPIRED_ERROR_CODE:
    case "WORKSPACE_MOVE_STALE":
    case "SESSION_MOVED":
    case "SIDE_CHAT_UNSUPPORTED":
    case "SESSION_NOT_ROOT":
    case "SESSION_ARCHIVED":
    case "SESSION_NOT_ARCHIVED":
    case "SHELL_JOB_OTHER_BACKEND":
    case "SHELL_JOB_CLEANUP_BUSY":
    case "SHELL_JOB_CLEANUP_UNCONFIRMED":
    case "SESSION_RUNNING":
    case SESSION_OCCUPIED_ERROR_CODE:
      return 409;
    default:
      return 500;
  }
}
