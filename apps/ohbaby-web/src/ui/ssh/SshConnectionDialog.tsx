import { t } from "../../i18n/index.js";
import type { UiSshConnection, UiSshTarget } from "ohbaby-sdk";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { sshErrorText } from "./ssh-text.js";
import { useSshLogin, useSshLoginStep } from "./use-ssh-login.js";

export interface SavedSshConnection {
  readonly connections: readonly UiSshConnection[];
  readonly target: UiSshTarget;
  /** Typed here and kept only for the login that may follow. */
  readonly password?: string;
}

/**
 * Adds or edits a manual SSH connection. Testing is optional and only logs
 * in; saving never contacts the device and never stores the password.
 */
export function SshConnectionDialog(props: {
  readonly ssh: SshApi;
  /** Present when editing. */
  readonly connection?: UiSshConnection;
  readonly passwordSupported: boolean;
  readonly onSaved: (saved: SavedSshConnection) => void;
  readonly onClose: () => void;
}): ReactElement {
  const { connection } = props;
  const [host, setHost] = useState(connection?.label ?? "");
  const [port, setPort] = useState(
    connection?.port === undefined ? "" : String(connection.port),
  );
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [account, setAccount] = useState<string>();
  const id = useId();
  const hostRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    hostRef.current?.focus();
  }, []);
  const login = useSshLogin(props.ssh, (result) => {
    if (result.kind === "login") setAccount(result.account);
  });
  const step = useSshLoginStep(login);
  const testing = login.state.status === "connecting";
  const asking = login.state.status === "prompt";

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
  const edited = (): void => {
    setError(undefined);
    setAccount(undefined);
    if (login.state.status !== "idle") login.stop();
  };
  // A password belongs to the device it was typed for.
  const retargeted = (): void => {
    setPassword("");
    edited();
  };
  const secret = password === "" ? {} : { password };
  const test = (): void => {
    const value = target();
    if (!value) return;
    setError(undefined);
    setAccount(undefined);
    login.start({ action: "test", ...value, ...secret });
    // The host has it now, and remembers it for this device if it worked.
    setPassword("");
  };
  const save = async (): Promise<void> => {
    const value = target();
    if (!value || saving || testing) return;
    login.stop();
    setSaving(true);
    setError(undefined);
    try {
      const result = await props.ssh.request({
        action: "save",
        ...(connection ? { id: connection.id } : {}),
        ...value,
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      setPassword("");
      props.onSaved({
        connections: result.connections,
        target: value,
        ...secret,
      });
    } catch (cause) {
      setError(sshErrorText(cause));
      setSaving(false);
    }
  };
  const submitOnEnter = (event: React.KeyboardEvent): void => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void save();
  };

  return (
    <ConfirmDialog
      form
      title={connection ? t("ssh.edit") : t("ssh.add")}
      busy={saving}
      error={
        error ?? (login.state.status === "failed" ? login.state.message : null)
      }
      confirmLabel={
        asking
          ? (step?.confirmLabel ?? t("ssh.continue"))
          : connection
            ? t("common.save")
            : t("common.add")
      }
      confirmDisabled={
        asking ? step?.confirmDisabled : testing || host.trim() === ""
      }
      {...(asking || testing
        ? {}
        : { secondary: { label: t("ssh.test"), onClick: test } })}
      onConfirm={() => {
        if (asking) step?.onConfirm();
        else void save();
      }}
      onCancel={() => {
        // Cancel first leaves the test, then the form.
        if (asking || testing) login.stop();
        else props.onClose();
      }}
    >
      {asking ? (
        step?.body
      ) : (
        <>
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
                  retargeted();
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
                  retargeted();
                }}
                onKeyDown={submitOnEnter}
              />
            </div>
          </div>
          {props.passwordSupported ? (
            <div className="ohb-ssh-field">
              <label htmlFor={`${id}-password`}>
                {t("ssh.password")}
                <span>{t("ssh.optional")}</span>
              </label>
              <input
                id={`${id}-password`}
                type="password"
                autoComplete="off"
                aria-describedby={`${id}-hint`}
                disabled={saving}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                  edited();
                }}
                onKeyDown={submitOnEnter}
              />
              <small id={`${id}-hint`}>{t("ssh.keyHint")}</small>
            </div>
          ) : null}
          {testing ? (
            step?.body
          ) : account !== undefined ? (
            <p role="status">{t("ssh.account", { account })}</p>
          ) : null}
        </>
      )}
    </ConfirmDialog>
  );
}
