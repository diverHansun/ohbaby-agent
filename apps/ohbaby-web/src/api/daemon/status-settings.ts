/** Render only the settings reported for this Status invocation. */
export function statusSettingsRows(data: Record<string, unknown> | null): {
  label: string;
  value: string;
}[] {
  const mode = data?.executionMode;
  const level = data?.permissionLevel;
  return [
    {
      label: "mode",
      value:
        mode === "auto" ? "Auto" : mode === "plan" ? "Plan" : "Unavailable",
    },
    {
      label: "permission",
      value: permissionLevelLabel(level),
    },
  ];
}

export function permissionLevelLabel(level: unknown): string {
  if (level === "default") return "Ask for approval";
  if (level === "full-access") return "Full access";
  return "Unavailable";
}
