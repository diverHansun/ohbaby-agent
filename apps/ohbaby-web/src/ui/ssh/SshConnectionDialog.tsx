import { t } from "../../i18n/index.js";
import { Server } from "lucide-react";
import type { UiSshConnection, UiSshTarget } from "ohbaby-sdk";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { menuItemMatches } from "../shared/Menu.js";
import { sshAddress, sshErrorText } from "./ssh-text.js";

/**
 * Adds a device to Connections, or edits one. Neither contacts the device: it
 * asks for its password when it is tested or first used. Adding offers the
 * aliases of `~/.ssh/config`; picking one only fills in the host.
 */
export function SshConnectionDialog(props: {
  readonly ssh: SshApi;
  /** Present when editing. */
  readonly connection?: UiSshConnection;
  /** Everything added so far, hidden or not. */
  readonly connections: readonly UiSshConnection[];
  readonly onSaved: (connections: readonly UiSshConnection[]) => void;
  /** The saved password is gone; the card stays open. */
  readonly onPasswordCleared: (connections: readonly UiSshConnection[]) => void;
  readonly onClose: () => void;
}): ReactElement {
  const { connection, ssh } = props;
  const adding = connection === undefined;
  const [host, setHost] = useState(connection?.label ?? "");
  const [port, setPort] = useState(
    connection?.port === undefined ? "" : String(connection.port),
  );
  const [aliases, setAliases] = useState<readonly string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [password, setPassword] = useState<
    "none" | "saved" | "asking" | "clearing" | "cleared"
  >(connection?.hasSavedPassword ? "saved" : "none");
  const [clearError, setClearError] = useState<string>();
  const id = useId();
  const hostRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    hostRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!adding) return;
    let current = true;
    ssh.request({ action: "aliases" }).then(
      (result) => {
        if (current && result.kind === "aliases") setAliases(result.aliases);
      },
      // Only a shortcut: the host can still be typed.
      () => undefined,
    );
    return (): void => {
      current = false;
    };
  }, [ssh, adding]);

  const target = (): UiSshTarget | undefined => {
    const name = host.trim();
    if (name === "") {
      setError(t("ssh.enterHost"));
      return undefined;
    }
    if (port.trim() === "") return { host: name };
    const number = Number(port.trim());
    if (!Number.isInteger(number) || number < 1 || number > 65535) {
      setError(t("ssh.enterPort"));
      return undefined;
    }
    return { host: name, port: number };
  };
  const save = async (): Promise<void> => {
    const value = saving ? undefined : target();
    if (!value) return;
    setSaving(true);
    setError(undefined);
    try {
      const result = await ssh.request({
        action: "save",
        ...(connection ? { id: connection.id } : {}),
        ...value,
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      props.onSaved(result.connections);
    } catch (cause) {
      setError(sshErrorText(cause));
      setSaving(false);
    }
  };
  const clearPassword = async (from: UiSshConnection): Promise<void> => {
    setPassword("clearing");
    setClearError(undefined);
    try {
      const result = await ssh.request({
        action: "forgetPassword",
        id: from.id,
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      setPassword("cleared");
      props.onPasswordCleared(result.connections);
    } catch (cause) {
      setClearError(sshErrorText(cause));
      setPassword("asking");
    }
  };
  const submitOnEnter = (event: React.KeyboardEvent): void => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void save();
  };

  // Aliases left to add that match the host typed so far. A port makes it
  // another entry, and so does one that was added with its own user or port.
  const typed = host.trim();
  const offered = aliases.filter(
    (alias) =>
      port.trim() === "" &&
      alias !== typed &&
      menuItemMatches(alias, typed) &&
      !props.connections.some(
        (entry) =>
          entry.host === alias &&
          entry.user === undefined &&
          entry.port === undefined,
      ),
  );
  const savedAddress =
    connection && sshAddress({ host: connection.label, port: connection.port });
  return (
    <>
      <ConfirmDialog
        form
        title={adding ? t("ssh.add") : t("ssh.edit")}
        busy={saving}
        error={error}
        confirmLabel={adding ? t("common.add") : t("common.save")}
        confirmDisabled={host.trim() === ""}
        onConfirm={() => void save()}
        onCancel={props.onClose}
      >
        <div className="ohb-ssh-row">
          <div className="ohb-ssh-field">
            <label htmlFor={`${id}-host`}>{t("ssh.sshHost")}</label>
            <input
              ref={hostRef}
              id={`${id}-host`}
              type="text"
              autoCapitalize="none"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={t("ssh.alias")}
              disabled={saving}
              value={host}
              onChange={(event) => {
                setHost(event.target.value);
                setError(undefined);
              }}
              onKeyDown={submitOnEnter}
            />
          </div>
          <div className="ohb-ssh-field is-port">
            <label htmlFor={`${id}-port`}>{t("ssh.port")}</label>
            <input
              id={`${id}-port`}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder={t("ssh.default")}
              disabled={saving}
              value={port}
              onChange={(event) => {
                setPort(event.target.value);
                setError(undefined);
              }}
              onKeyDown={submitOnEnter}
            />
          </div>
        </div>
        {offered.length > 0 ? (
          <>
            <span id={`${id}-aliases`} className="ohb-ssh-aliases-label">
              {t("settings.sshFrom")}
            </span>
            <ul
              className="ohb-remote-list ohb-ssh-aliases"
              aria-labelledby={`${id}-aliases`}
            >
              {offered.map((alias) => (
                <li key={alias}>
                  <button
                    type="button"
                    title={alias}
                    disabled={saving}
                    onClick={() => {
                      setHost(alias);
                      setError(undefined);
                      hostRef.current?.focus();
                    }}
                  >
                    <Server aria-hidden="true" size={14} />
                    <span>{alias}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {password === "cleared" && savedAddress ? (
          <p role="status">
            {t("settings.passwordForgotten", { address: savedAddress })}
          </p>
        ) : password !== "none" ? (
          <button
            type="button"
            className="ohb-text-button ohb-ssh-clear-password"
            disabled={saving}
            onClick={() => {
              setPassword("asking");
            }}
          >
            {t("settings.clearPassword")}
          </button>
        ) : null}
      </ConfirmDialog>
      {connection && (password === "asking" || password === "clearing") ? (
        <ConfirmDialog
          title={t("settings.clearPasswordTitle")}
          subject={savedAddress}
          description={t("settings.clearPasswordHint")}
          confirmLabel={t("settings.clearPasswordConfirm")}
          danger
          busy={password === "clearing"}
          error={clearError}
          onConfirm={() => void clearPassword(connection)}
          onCancel={() => {
            setClearError(undefined);
            setPassword("saved");
          }}
        />
      ) : null}
    </>
  );
}
