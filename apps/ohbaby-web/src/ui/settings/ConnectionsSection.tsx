import { useI18n } from "../../i18n/index.js";
import { MoreHorizontal } from "lucide-react";
import type { UiSshConnection } from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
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

type DialogAction = "test" | "edit" | "delete";
type Action = DialogAction | "forget";

function address({ label, port }: UiSshConnection): string {
  return sshAddress({ host: label, port });
}

/**
 * SSH devices chats can run on. Entries from `~/.ssh/config` are read-only;
 * reading the list never contacts a device, so it shows no online state.
 */
export function ConnectionsSection(props: {
  readonly ssh: SshApi;
  readonly visible: boolean;
}): ReactElement {
  const { t } = useI18n();
  const { ssh, visible } = props;
  const [list, setList] = useState<{
    readonly connections: readonly UiSshConnection[];
    readonly passwordSupported: boolean;
  }>();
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
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();
  /** How the last password change went. */
  const [password, setPassword] = useState<{
    readonly failed?: true;
    readonly text: string;
  }>();
  const ticket = useRef(0);
  const load = useCallback(async (): Promise<void> => {
    const current = ++ticket.current;
    try {
      const result = await ssh.request({ action: "list" });
      if (current !== ticket.current || result.kind !== "connections") return;
      setList(result);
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
  const closeDialog = (): void => {
    setDialog(undefined);
    setDeleteError(undefined);
  };
  const saved = (connections: readonly UiSshConnection[]): void => {
    // A read still on its way is older than this.
    ticket.current += 1;
    setList((current) => ({
      passwordSupported: current?.passwordSupported ?? true,
      connections,
    }));
    closeDialog();
  };
  const remove = async (connection: UiSshConnection): Promise<void> => {
    setDeleting(true);
    setDeleteError(undefined);
    try {
      const result = await ssh.request({ action: "delete", id: connection.id });
      if (result.kind === "connections") saved(result.connections);
    } catch (cause) {
      setDeleteError(sshErrorText(cause));
    } finally {
      setDeleting(false);
    }
  };
  const forget = async (connection: UiSshConnection): Promise<void> => {
    setPassword(undefined);
    try {
      const result = await ssh.request({
        action: "forgetPassword",
        id: connection.id,
      });
      if (result.kind !== "connections") throw new Error(t("ssh.unexpected"));
      setPassword({
        text: t("settings.passwordForgotten", { address: address(connection) }),
      });
    } catch (cause) {
      setPassword({
        failed: true,
        text: `${address(connection)}: ${sshErrorText(cause)}`,
      });
    }
  };
  const menuItem = (
    label: string,
    action: Action,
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
        if (action === "forget") void forget(menu.connection);
        else {
          setPassword(undefined);
          setDialog({ action, connection: menu.connection });
        }
      }}
    >
      {label}
    </button>
  );

  return (
    <section
      className="ohb-settings-section"
      aria-label={t("settings.connections")}
    >
      <SectionHeader
        title={t("settings.connections")}
        action={
          ssh.available ? (
            <button
              type="button"
              className="ohb-text-button"
              onClick={() => {
                setPassword(undefined);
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
      {password ? (
        <p
          className={`ohb-settings-status${password.failed ? " is-error" : ""}`}
          role={password.failed ? "alert" : "status"}
        >
          {password.text}
        </p>
      ) : null}
      {list?.connections.length === 0 ? (
        <p className="ohb-settings-status">{t("settings.noSsh")}</p>
      ) : null}
      {(list?.connections ?? []).map((connection) => (
        <SettingsRow
          key={connection.id}
          label={address(connection)}
          description={
            connection.source === "config" ? t("settings.sshFrom") : undefined
          }
          control={
            <IconButton
              label={t("settings.sshActions", { address: address(connection) })}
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
          }
        />
      ))}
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
          {list?.passwordSupported
            ? menuItem(t("settings.forgetPassword"), "forget")
            : null}
          {menu.connection.source === "manual" ? (
            <>
              {menuItem(t("common.edit"), "edit")}
              {menuItem(t("common.delete"), "delete", true)}
            </>
          ) : null}
        </Menu>
      ) : null}
      {dialog?.action === "add" || dialog?.action === "edit" ? (
        <SshConnectionDialog
          ssh={ssh}
          {...(dialog.action === "edit"
            ? { connection: dialog.connection }
            : {})}
          passwordSupported={list?.passwordSupported ?? true}
          verifyPassword
          onSaved={({ connections, passwordSaveFailed }) => {
            saved(connections);
            if (passwordSaveFailed)
              setPassword({ failed: true, text: t("ssh.passwordUnsaved") });
          }}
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
          onClose={closeDialog}
        />
      ) : null}
      {dialog?.action === "delete" ? (
        <ConfirmDialog
          title={t("settings.deleteConnection")}
          subject={address(dialog.connection)}
          description={t("settings.deleteConnectionHint")}
          confirmLabel={t("common.delete")}
          danger
          busy={deleting}
          error={deleteError}
          onConfirm={() => void remove(dialog.connection)}
          onCancel={closeDialog}
        />
      ) : null}
    </section>
  );
}
