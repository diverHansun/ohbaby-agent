import type { ReactElement } from "react";
import { useId } from "react";
import {
  languageNames,
  type LanguagePreference,
  useI18n,
} from "../../i18n/index.js";
import { FieldRow } from "./FieldRow.js";
import { SectionHeader } from "./SectionFrame.js";

export function GeneralSection(): ReactElement {
  const { t, preference, setPreference } = useI18n();
  const id = useId();
  return (
    <section
      className="ohb-settings-section"
      aria-label={t("settings.general")}
    >
      <SectionHeader title={t("settings.general")} />
      <FieldRow id={id} label={t("settings.language")}>
        <select
          id={id}
          className="ohb-settings-select"
          value={preference}
          onChange={(event) => {
            setPreference(event.currentTarget.value as LanguagePreference);
          }}
        >
          <option value="system">{t("settings.system")}</option>
          {Object.entries(languageNames).map(([code, name]) => (
            <option key={code} value={code} lang={code}>
              {name}
            </option>
          ))}
        </select>
      </FieldRow>
    </section>
  );
}
