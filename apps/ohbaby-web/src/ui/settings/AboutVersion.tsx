import { useI18n } from "../../i18n/index.js";
import { type ReactElement, useEffect, useState } from "react";
import type { DesktopCli } from "../../ohbaby-desktop.js";
import { CopyButton } from "../shared/CopyButton.js";
import { SettingsRow } from "../shared/SettingsRow.js";
import {
  compareVersions,
  desktopUpdate,
  openUpdateWindow,
  updateLabel,
  useDesktopUpdate,
} from "../update/desktop-update.js";

/**
 * The Version row. In the desktop app it also checks for updates, and says so
 * when the terminal's `ohbaby` is a different version.
 */
export function AboutVersion(props: {
  readonly version: string | undefined;
  readonly visible: boolean;
}): ReactElement | null {
  const { t } = useI18n();
  const state = useDesktopUpdate();
  const [check, setCheck] = useState<"none" | "asked" | "failed">("none");
  const cli = useCli(props.visible);
  const version = state?.currentVersion ?? props.version;
  if (version === undefined) return null;

  const offer = state && updateLabel(state);
  const checking = state?.status === "checking";
  // Only an answer to a click here is worth a line; background checks are quiet.
  const note =
    !state || checking || check === "none"
      ? undefined
      : check === "failed" || state.status === "error"
        ? (state.message ?? t("settings.checkFailed"))
        : state.status === "idle"
          ? (state.message ?? t("settings.upToDate"))
          : undefined;
  const runCheck = (): void => {
    setCheck("none");
    desktopUpdate()
      ?.check()
      .then(
        () => {
          setCheck("asked");
        },
        () => {
          setCheck("failed");
        },
      );
  };

  return (
    <>
      <SettingsRow
        label={t("settings.version")}
        description={
          note === undefined ? undefined : <span role="status">{note}</span>
        }
        value={<code className="ohb-about-value">{version}</code>}
        control={
          <>
            {state ? (
              <button
                type="button"
                className="ohb-text-button"
                disabled={checking}
                onClick={offer ? openUpdateWindow : runCheck}
              >
                {checking
                  ? t("settings.checking")
                  : (offer ?? t("settings.checkUpdate"))}
              </button>
            ) : null}
            <CopyButton
              label={t("settings.copy", { label: t("settings.version") })}
              copiedLabel={t("settings.copied", {
                label: t("settings.version"),
              })}
              text={version}
            />
          </>
        }
      />
      {state && cli ? (
        <CliNote appVersion={state.currentVersion} cli={cli} />
      ) : null}
    </>
  );
}

/** Read again each time About opens, so a fixed mismatch goes away. */
function useCli(visible: boolean): DesktopCli | null {
  const [cli, setCli] = useState<DesktopCli | null>(null);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    desktopUpdate()
      ?.getCliVersion()
      .then(
        (found) => {
          if (current) setCli(found);
        },
        () => undefined,
      );
    return (): void => {
      current = false;
      setCli(null);
    };
  }, [visible]);
  return cli;
}

function CliNote(props: {
  readonly appVersion: string;
  readonly cli: DesktopCli;
}): ReactElement | null {
  const { t } = useI18n();
  const { version, kind } = props.cli;
  const order = compareVersions(version, props.appVersion);
  if (order === null || order === 0) return null;
  return (
    <div className="ohb-about-cli" role="note">
      <strong>{t("settings.terminalVersion", { version })}</strong>
      {order > 0 ? (
        t("settings.cliNewer")
      ) : kind === "script" ? (
        <CliCommand command={`ohbaby update ${props.appVersion}`} />
      ) : (
        t(kind === "npm" ? "settings.cliNpm" : "settings.cliOther")
      )}
    </div>
  );
}

function CliCommand(props: { readonly command: string }): ReactElement {
  const { t } = useI18n();
  const [start, end] = t("settings.quitUpdate", { command: "{command}" }).split(
    "{command}",
  );
  return (
    <>
      {start}
      <code>{props.command}</code>
      {end}
      <CopyButton
        label={t("settings.copy", { label: props.command })}
        copiedLabel={t("settings.copied", { label: props.command })}
        text={props.command}
      />
    </>
  );
}
