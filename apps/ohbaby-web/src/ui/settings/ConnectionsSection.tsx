import { useI18n } from "../../i18n/index.js";
import { ChevronRight, MoreHorizontal } from "lucide-react";
import type { UiSshConnection } from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { IconButton } from "../shared/IconButton.js";
import { anchorBelow, Menu, type MenuAnchor } from "../shared/Menu.js";
import { SettingsRow } from "../shared/SettingsRow.js";
import { sshAddress, sshErrorText } from "../ssh/ssh-text.js";
import { SshConnectionDialog } from "../ssh/SshConnectionDialog.js";
import { SshLoginDialog } from "../ssh/SshLoginDialog.js";
import { SectionHeader } from "./SectionFrame.js";

type DialogAction = "test" | "edit" | "remove";

function address({ label, port }: UiSshConnection): string {
  return sshAddress({ host: label, port });
}

/**
 * The SSH devices the user added. Reading the list never contacts a device, so
 * it shows no online state. Hiding or removing one only changes what new chats
 * offer: chats, terminals, SSH settings and saved passwords stay.
 */
export function ConnectionsSection(props: {
  readonly ssh: SshApi;
  readonly visible: boolean;
}): ReactElement {
  const { t } = useI18n();
  const { ssh, visible } = props;
  const [connections, setConnections] = useState<readonly UiSshConnection[]>();
  const [showHidden, setShowHidden] = useState(false);
  const [error, setError] = useState<string>();
  const [menu, setMenu] = useState<{
    readonly anchor: MenuAnchor;
    readonly trigger: HTMLElement;
    readonly connection: UiSshConnection;
  }>();
  const [dialog, setDialog] = useState<
    | { readonly action: "add" }
    | { readonly action: DialogAction; readonly connection: UiSshConnection }
  >();
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string>();
  /** A device that couldn't be hidden or shown. */
  const [hideError, setHideError] = useState<string>();
  const sectionRef = useRef<HTMLElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  /** Takes the focus of a row that is about to leave its place. */
  const nextFocus = useRef<HTMLElement | null>(null);
  const ticket = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const current = ++ticket.current;
    try {
      const result = await ssh.request({ action: "list" });
      if (current !== ticket.current || result.kind !== "connections") return;
      setConnections(result.connections);
      setError(undefined);
    } catch (cause) {
      if (current === ticket.current) setError(sshErrorText(cause));
    }
  }, [ssh]);
  useEffect(() => {
    if (!visible || !ssh.available) return;
    void load();
    return (): void => {
      ticket.current += 1;
    };
  }, [visible, ssh, load]);
  useLayoutEffect(() => {
    const next = nextFocus.current;
    nextFocus.current = null;
    if (!next || document.activeElement !== document.body) return;
    (next.isConnected ? next : addRef.current)?.focus({ preventScroll: true });
  }, [connections]);
  const closeDialog = (): void => {
    setDialog(undefined);
    setRemoveError(undefined);
  };
  const update = (next: readonly UiSshConnection[]): void => {
    // A read still on its way is older than this.
    ticket.current += 1;
    setConnections(next);
    setError(undefined);
  };
  const leaveRow = (id: string): void => {
    const rows = [
      ...(sectionRef.current?.querySelectorAll<HTMLElement>(
        "[data-connection-id]",
      ) ?? []),
    ];
    const index = rows.findIndex((row) => row.dataset.connectionId === id);
    nextFocus.current =
      rows.at(index + 1)?.querySelector<HTMLElement>("button") ??
      addRef.current;
  };
  const remove = async ({ id }: UiSshConnection): Promise<void> => {
    setRemoving(true);
    setRemoveError(undefined);
    try {
      const result = await ssh.request({ action: "delete", id });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      leaveRow(id);
      update(result.connections);
      closeDialog();
    } catch (cause) {
      setRemoveError(sshErrorText(cause));
    } finally {
      setRemoving(false);
    }
  };
  const setHidden = async (
    connection: UiSshConnection,
    hidden: boolean,
  ): Promise<void> => {
    setHideError(undefined);
    try {
      const result = await ssh.request({
        action: "setHidden",
        id: connection.id,
        hidden,
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      leaveRow(connection.id);
      update(result.connections);
    } catch (cause) {
      setHideError(`${address(connection)}: ${sshErrorText(cause)}`);
    }
  };
  const menuItem = (
    label: string,
    action: DialogAction | "hide",
    danger = false,
  ): ReactElement => (
    <button
      type="button"
      role="menuitem"
      className={danger ? "is-danger" : undefined}
      onClick={() => {
        if (!menu) return;
        menu.trigger.focus({ preventScroll: true });
        setMenu(undefined);
        if (action === "hide") void setHidden(menu.connection, true);
        else {
          setHideError(undefined);
          setDialog({ action, connection: menu.connection });
        }
      }}
    >
      {label}
    </button>
  );

  const row = (connection: UiSshConnection): ReactElement => (
    <div key={connection.id} data-connection-id={connection.id}>
      <SettingsRow
        label={address(connection)}
        muted={connection.hidden}
        control={
          <>
            {connection.hidden ? (
              <button
                type="button"
                className="ohb-text-button"
                aria-label={t("settings.showDevice", {
                  address: address(connection),
                })}
                onClick={() => void setHidden(connection, false)}
              >
                {t("common.show")}
              </button>
            ) : null}
            <IconButton
              label={t("settings.sshActions", { address: address(connection) })}
              className="ohb-settings-hover-action"
              aria-haspopup="menu"
              aria-expanded={menu?.connection.id === connection.id}
              onClick={(event) => {
                setMenu({
                  anchor: anchorBelow(event.currentTarget),
                  trigger: event.currentTarget,
                  connection,
                });
              }}
            >
              <MoreHorizontal aria-hidden="true" size={15} />
            </IconButton>
          </>
        }
      />
    </div>
  );
  const shown = connections?.filter(({ hidden }) => !hidden) ?? [];
  const hidden = connections?.filter((entry) => entry.hidden) ?? [];
  // The next device to be hidden starts folded away again.
  if (showHidden && hidden.length === 0) setShowHidden(false);

  return (
    <section
      ref={sectionRef}
      className="ohb-settings-section"
      aria-label={t("settings.connections")}
    >
      <SectionHeader
        title={t("settings.connections")}
        action={
          ssh.available ? (
            <button
              ref={addRef}
              type="button"
              className="ohb-text-button"
              onClick={() => {
                setHideError(undefined);
                setDialog({ action: "add" });
              }}
            >
              {t("common.add")}
            </button>
          ) : undefined
        }
      />
      <p className="ohb-settings-intro">
        {ssh.available ? t("settings.sshHint") : t("settings.sshLocal")}
      </p>
      {error ? (
        <p className="ohb-settings-status is-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="ohb-text-button"
            onClick={() => void load()}
          >
            {t("common.retry")}
          </button>
        </p>
      ) : null}
      {hideError ? (
        <p className="ohb-settings-status is-error" role="alert">
          {hideError}
        </p>
      ) : null}
      {connections?.length === 0 ? (
        <p className="ohb-settings-status">{t("settings.noSsh")}</p>
      ) : null}
      {shown.map(row)}
      {hidden.length > 0 ? (
        <button
          type="button"
          className="ohb-text-button ohb-connections-hidden"
          aria-expanded={showHidden}
          onClick={() => {
            setShowHidden(!showHidden);
          }}
        >
          <ChevronRight
            aria-hidden="true"
            size={14}
            className={`ohb-settings-disclosure-chevron${showHidden ? " is-open" : ""}`}
          />
          {t(showHidden ? "settings.hiddenDevices" : "settings.showHidden", {
            count: hidden.length,
          })}
        </button>
      ) : null}
      {showHidden ? hidden.map(row) : null}
      {menu ? (
        <Menu
          anchor={menu.anchor}
          label={t("settings.sshActions", {
            address: address(menu.connection),
          })}
          title={address(menu.connection)}
          className="is-compact"
          onClose={(restoreFocus) => {
            if (restoreFocus) menu.trigger.focus({ preventScroll: true });
            setMenu(undefined);
          }}
        >
          {menuItem(t("settings.testConnection"), "test")}
          {menuItem(t("common.edit"), "edit")}
          {menu.connection.hidden ? null : menuItem(t("common.hide"), "hide")}
          {menuItem(t("common.remove"), "remove", true)}
        </Menu>
      ) : null}
      {dialog?.action === "add" || dialog?.action === "edit" ? (
        <SshConnectionDialog
          ssh={ssh}
          {...(dialog.action === "edit"
            ? { connection: dialog.connection }
            : {})}
          connections={connections ?? []}
          onSaved={(next) => {
            update(next);
            closeDialog();
          }}
          onPasswordCleared={update}
          onClose={closeDialog}
        />
      ) : null}
      {dialog?.action === "test" ? (
        <SshLoginDialog
          ssh={ssh}
          title={t("settings.testAddress", {
            address: address(dialog.connection),
          })}
          request={{
            action: "test",
            host: dialog.connection.host,
            ...(dialog.connection.user === undefined
              ? {}
              : { user: dialog.connection.user }),
            ...(dialog.connection.port === undefined
              ? {}
              : { port: dialog.connection.port }),
          }}
          onResult={(result) =>
            Promise.resolve(
              result.kind === "login"
                ? t("ssh.account", { account: result.account })
                : undefined,
            )
          }
          onClose={() => {
            closeDialog();
            // Even a cancelled test may have saved or dropped a password.
            void load();
          }}
        />
      ) : null}
      {dialog?.action === "remove" ? (
        <ConfirmDialog
          title={t("settings.removeDevice")}
          subject={address(dialog.connection)}
          description={t("settings.removeDeviceHint")}
          confirmLabel={t("common.remove")}
          danger
          busy={removing}
          error={removeError}
          onConfirm={() => void remove(dialog.connection)}
          onCancel={closeDialog}
        />
      ) : null}
    </section>
  );
}
