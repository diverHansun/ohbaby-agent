import type { t } from "../../i18n/index.js";

export const SETTINGS_SECTIONS = [
  "general",
  "models",
  "memory",
  "mcp",
  "skills",
  "search",
  "connections",
  "archived",
  "about",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function sectionLabel(
  section: SettingsSection,
  translate: typeof t,
): string {
  if (section === "mcp") return "MCP";
  if (section === "skills") return "Skills";
  if (section === "search") return translate("settings.webSearch");
  return translate(`settings.${section}`);
}

const STORAGE_KEY = "ohbaby.settings.section";

function isSection(value: unknown): value is SettingsSection {
  return SETTINGS_SECTIONS.some((section) => section === value);
}

/** The section shown on the first open of a page load: last time's, else Models. */
export function readLastSection(): SettingsSection {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isSection(stored) ? stored : "models";
  } catch {
    return "models";
  }
}

export function rememberSection(section: SettingsSection): void {
  try {
    localStorage.setItem(STORAGE_KEY, section);
  } catch {
    // Remembering the section is a convenience only.
  }
}
