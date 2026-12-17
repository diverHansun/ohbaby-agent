/**
 * One display name per permission level for the status bar, the selector,
 * the first message, resumed sessions and settings events (02 §5). A level
 * this client does not know stays visible as itself; it never reads as
 * another level.
 */
export function uiPermissionLevelLabel(level: unknown): string {
  if (level === "default") return "Ask for approval";
  if (level === "auto-review") return "Auto-review";
  if (level === "full-access") return "Full access";
  if (typeof level === "string" && level.trim() !== "")
    return `Unknown level (${level})`;
  return "Unavailable";
}
