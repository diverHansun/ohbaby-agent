import { useI18n } from "../../i18n/index.js";
import { ChevronRight } from "lucide-react";
import type { ReactElement } from "react";
import {
  SETTINGS_SECTIONS,
  sectionLabel,
  type SettingsSection,
} from "./sections.js";

/** Left column of the settings dialog; a full-width list on phones. */
export function SettingsNav(props: {
  readonly current: SettingsSection;
  readonly onSelect: (section: SettingsSection) => void;
}): ReactElement {
  const { t } = useI18n();
  return (
    <nav className="ohb-settings-nav" aria-label={t("settings.sections")}>
      {SETTINGS_SECTIONS.map((section) => (
        <button
          key={section}
          type="button"
          className="ohb-settings-nav-item"
          aria-current={section === props.current ? "page" : undefined}
          onClick={() => {
            props.onSelect(section);
          }}
        >
          <span>{sectionLabel(section, t)}</span>
          <ChevronRight
            aria-hidden="true"
            size={14}
            className="ohb-settings-nav-chevron"
          />
        </button>
      ))}
    </nav>
  );
}
