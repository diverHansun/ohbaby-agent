import { t } from "../../i18n/index.js";
/** Render only the settings reported for this Status invocation. */
export function statusSettingsRows(data: Record<string, unknown> | null): {
  label: string;
  value: string;
}[] {
  const mode = data?.executionMode;
  const level = data?.permissionLevel;
  return [
    {
      label: t("status.mode"),
      value:
        mode === "auto"
          ? t("status.auto")
          : mode === "plan"
            ? t("status.plan")
            : t("status.unavailable"),
    },
    {
      label: t("status.permission"),
      value: permissionLevelLabel(level),
    },
  ];
}

export function permissionLevelLabel(level: unknown): string {
  if (level === "default") return t("permission.default");
  if (level === "auto-review") return t("permission.autoReview");
  if (level === "full-access") return t("permission.fullAccess");
  return typeof level === "string" && level.trim()
    ? t("permission.unknown", { level })
    : t("status.unavailable");
}
