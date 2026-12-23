import { useI18n } from "../../i18n/index.js";
import type { ReactElement } from "react";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { CopyButton } from "../shared/CopyButton.js";
import { SettingsRow } from "../shared/SettingsRow.js";
import { AboutVersion } from "./AboutVersion.js";
import { SectionHeader, SectionStatus } from "./SectionFrame.js";
import { useSettingsResource } from "./useSettingsResource.js";

/** About: version and directories, each copyable; absent items are left out. */
export function AboutSection(props: {
  readonly settings: SettingsLayer;
  readonly visible: boolean;
}): ReactElement {
  const { t } = useI18n();
  const resource = useSettingsResource(props.settings, "about", props.visible);
  const about = resource.data;
  const rows: [string, string | undefined][] = about
    ? [
        [t("settings.home"), about.ohbabyHome],
        [t("settings.defaultDirectory"), about.defaultDirectory],
        [t("settings.diagnostics"), about.diagnosticsFile],
        [t("settings.logDirectory"), about.logDirectory],
      ]
    : [];
  return (
    <section
      className="ohb-settings-section ohb-settings-about"
      aria-label={t("settings.about")}
    >
      <SectionHeader title={t("settings.about")} />
      <SectionStatus resource={resource} />
      <AboutVersion version={about?.version} visible={props.visible} />
      {rows.map(([label, value]) =>
        value === undefined ? null : (
          <SettingsRow
            key={label}
            label={label}
            value={<code className="ohb-about-value">{value}</code>}
            control={
              <CopyButton
                label={t("settings.copy", { label })}
                copiedLabel={t("settings.copied", { label })}
                text={value}
              />
            }
          />
        ),
      )}
    </section>
  );
}
