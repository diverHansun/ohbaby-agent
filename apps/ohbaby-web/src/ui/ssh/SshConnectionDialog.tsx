import { t } from "../../i18n/index.js";
import type { UiSshConnection, UiSshTarget } from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { sshErrorText } from "./ssh-text.js";
import {
  RememberPassword,
  type SshSecret,
  useSshLogin,
  useSshLoginStep,
} from "./use-ssh-login.js";

export interface SavedSshConnection {
  readonly connections: readonly UiSshConnection[];
  readonly target: UiSshTarget;
  /** Typed here but not tried yet; only for the login that follows. */
  readonly secret?: SshSecret;
  /** The tested password worked, but this computer couldn't keep it. */
  readonly passwordSaveFailed?: boolean;
}

/**
 * Adds or edits a manual SSH connection. Without a password, saving never
 * contacts the device. The host only remembers a password that worked, so a
 * typed one is tried first, here or by the login that follows. The host holds
 * a tested password until the connection is saved.
 */
export function SshConnectionDialog(props: {
  readonly ssh: SshApi;
  /** Present when editing. */
  readonly connection?: UiSshConnection;
  readonly passwordSupported: boolean;
  /** Nothing logs in after this dialog, so a typed password is tried here. */
  readonly verifyPassword?: boolean;
  readonly onSaved: (saved: SavedSshConnection) => void;
  readonly onClose: () => void;
}): ReactElement {
  const { connection } = props;
  const [host, setHost] = useState(connection?.label ?? "");
  const [port, setPort] = useState(
    connection?.port === undefined ? "" : String(connection.port),
  );
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [account, setAccount] = useState<string>();
  const id = useId();
  const hostRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    hostRef.current?.focus();
  }, []);
  // The test that worked for what the form says now, held by the host.
  const tested = useRef<string>(undefined);
  const { ssh } = props;
  const dropTest = useCallback((): void => {
    if (tested.current !== undefined) ssh.release(tested.current);
    tested.current = undefined;
  }, [ssh]);
  useEffect(() => dropTest, [dropTest]);
  // The connection to save once its password has worked.
  const pending = useRef<UiSshTarget>(undefined);
  const login = useSshLogin(props.ssh, (result) => {
    if (result.kind !== "login") return;
    tested.current = result.testId;
    setAccount(result.account);
    if (pending.current) void store(pending.current);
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
  const stop = (): void => {
    pending.current = undefined;
    login.stop();
  };
  const edited = (): void => {
    dropTest();
    setError(undefined);
    setAccount(undefined);
    if (login.state.status !== "idle") stop();
  };
  // A password belongs to the device it was typed for.
  const retargeted = (): void => {
    setPassword("");
    edited();
  };
  const secret =
    password === "" ? undefined : { password, rememberPassword: remember };
  const test = (value = target(), saveAfter = false): void => {
    if (!value) return;
    dropTest();
    pending.current = saveAfter ? value : undefined;
    setError(undefined);
    setAccount(undefined);
    login.start({ action: "test", ...value, ...secret, deferSave: true });
    // The host has it now, and saving the connection refers to this test.
    setPassword("");
  };
  const save = (): void => {
    const value = target();
    if (!value || saving || testing) return;
    if (secret && props.verifyPassword) {
      test(value, true);
      return;
    }
    stop();
    void store(value, secret);
  };
  const store = async (
    value: UiSshTarget,
    untried?: SshSecret,
  ): Promise<void> => {
    pending.current = undefined;
    // The save owns the test from here on, unless it fails.
    const testId = tested.current;
    tested.current = undefined;
    setSaving(true);
    setError(undefined);
    try {
      const result = await props.ssh.request({
        action: "save",
        ...(connection ? { id: connection.id } : {}),
        ...value,
        ...(testId === undefined ? {} : { testId }),
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      setPassword("");
      props.onSaved({
        connections: result.connections,
        target: value,
        ...(untried ? { secret: untried } : {}),
        ...(result.passwordSaveFailed ? { passwordSaveFailed: true } : {}),
      });
    } catch (cause) {
      tested.current = testId;
      setError(sshErrorText(cause));
      setSaving(false);
    }
  };
  const submitOnEnter = (event: React.KeyboardEvent): void => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    save();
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
        : {
            secondary: {
              label: t("ssh.test"),
              onClick: (): void => {
                test();
              },
            },
          })}
      onConfirm={() => {
        if (asking) step?.onConfirm();
        else save();
      }}
      onCancel={() => {
        // Cancel first leaves the test, then the form.
        if (asking || testing) stop();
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
            <>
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
              <RememberPassword
                checked={remember}
                // A password that worked went to the host with its answer.
                disabled={saving || account !== undefined}
                onChange={(checked) => {
                  setRemember(checked);
                  edited();
                }}
              />
            </>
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
