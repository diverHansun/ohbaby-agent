import { t } from "../../i18n/index.js";
import { isDaemonRequestError } from "../../api/daemon/http.js";

// Browsers word a refused or dropped fetch differently.
const NETWORK_FAILURE =
  /^(Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|fetch failed)$/u;

// Protocol invariants the client checks; their wording is for developers.
const SYNC_FAILURE =
  /^(Permission subscription binding is missing or invalid|Daemon event is missing a valid sequence id|Daemon SSE payload must include a type)$/u;

// The server could not use the folder a request was scoped to.
const MISSING_FOLDER_CODES: ReadonlySet<string> = new Set([
  "directory-unavailable",
  "directory-not-directory",
]);

/** Turns a raw error message into one a user can act on. */
export function readableError(message: string): string {
  if (NETWORK_FAILURE.test(message)) {
    return t("shared.network");
  }
  if (SYNC_FAILURE.test(message)) {
    globalThis.console.warn(`[ohbaby] ${message}`);
    return t("shared.sync");
  }
  return message;
}

/** A chat whose folder is gone opens again after Move to workspace. */
export function sessionOpenError(error: unknown): string {
  if (
    isDaemonRequestError(error) &&
    error.code !== undefined &&
    MISSING_FOLDER_CODES.has(error.code)
  ) {
    return t("shared.folder");
  }
  return error instanceof Error ? error.message : String(error);
}

// These codes are shared with the CLI. Localize only the Web presentation.
export function sessionActionErrorText(
  action: "edit" | "fork",
  error: unknown,
): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  if (code === "SESSION_NOT_FOUND") return t("session.gone");
  if (code === "SESSION_ARCHIVED")
    return t(
      action === "edit" ? "session.archivedEdit" : "session.archivedFork",
    );
  if (code === "SESSION_MOVED")
    return t(action === "edit" ? "session.movedEdit" : "session.movedFork");
  if (action === "fork" && code === "FORK_TARGET_INVALID")
    return t("session.forkInvalid");
  if (action === "edit") {
    switch (code) {
      case "REWIND_TARGET_INVALID":
        return t("session.editInvalid");
      case "REWIND_BEFORE_COMPACTION":
        return t("session.compacted");
      case "REWIND_FILES_CONFLICT":
        return t("session.changed");
      case "REWIND_UNDO_EXPIRED":
        return t("session.expired");
      case "SESSION_RUNNING":
        return t("session.busy");
      case "REWIND_SKILL_UNAVAILABLE":
      case "REWIND_FILES_FAILED":
        return detail;
    }
  }
  return t("session.detail", { detail });
}
