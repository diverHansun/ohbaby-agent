import { useI18n } from "../../i18n/index.js";
import { type ReactElement, useEffect, useState } from "react";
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
  const cliVersion = useCliVersion(props.visible);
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
      {state && cliVersion ? (
        <CliNote appVersion={state.currentVersion} cliVersion={cliVersion} />
      ) : null}
    </>
  );
}

/** Read again each time About opens, so a fixed mismatch goes away. */
function useCliVersion(visible: boolean): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    desktopUpdate()
      ?.getCliVersion()
      .then(
        (found) => {
          if (current) setVersion(found);
        },
        () => undefined,
      );
    return (): void => {
      current = false;
      setVersion(null);
    };
  }, [visible]);
  return version;
}

function CliNote(props: {
  readonly appVersion: string;
  readonly cliVersion: string;
}): ReactElement | null {
  const { t } = useI18n();
  const order = compareVersions(props.cliVersion, props.appVersion);
  if (order === null || order === 0) return null;
  const [start, end] = t("settings.quitUpdate", { command: "{command}" }).split(
    "{command}",
  );
  return (
    <p className="ohb-about-cli" role="note">
      <strong>
        {t("settings.terminalVersion", { version: props.cliVersion })}
      </strong>
      {order < 0 ? (
        <>
          {start}
          <code>ohbaby update</code>
          {end}
        </>
      ) : (
        t("settings.cliNewer")
      )}
    </p>
  );
}
