import type { UiPermissionLevel, UiPermissionMode } from "./snapshot.js";

export interface UiInitialPermission {
  readonly level?: UiPermissionLevel;
  readonly mode?: UiPermissionMode;
}

export function isUiPermissionLevel(
  level: unknown,
): level is UiPermissionLevel {
  return (
    level === "default" || level === "auto-review" || level === "full-access"
  );
}

export function isUiInitialPermission(
  value: unknown,
): value is UiInitialPermission {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { level, mode } = value as Record<string, unknown>;
  return (
    Object.keys(value).every((key) => key === "mode" || key === "level") &&
    (level !== undefined || mode !== undefined) &&
    (level === undefined || isUiPermissionLevel(level)) &&
    (mode === undefined || mode === "plan" || mode === "auto")
  );
}

export interface DaemonStartupIntent {
  /** Client understands the third permission level. */
  readonly autoReview?: boolean;
  readonly startupSessionMode?: { readonly type: "continue" | "fresh" };
  readonly resumeSessionId?: string;
  readonly initialPermission?: UiInitialPermission;
}
