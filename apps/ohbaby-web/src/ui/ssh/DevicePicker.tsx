import { t } from "../../i18n/index.js";
import { Check, Laptop, Server, Settings2 } from "lucide-react";
import type { UiSshConnection, UiSshTarget } from "ohbaby-sdk";
import {
  Fragment,
  type ReactElement,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { SshApi } from "../../runtime/index.js";
import { centerCurrentItem, Menu, type MenuAnchor } from "../shared/Menu.js";
import { sshAddress, sshErrorText } from "./ssh-text.js";

/** Longer lists get the filter field, like the model menu. */
const FILTER_FROM = 9;

export type DevicePickerState =
  /** A new chat: any device can still be picked. */
  | {
      readonly kind: "draft";
      readonly remote?: { readonly target: UiSshTarget };
    }
  /** An existing chat: its device is settled. */
  | {
      readonly kind: "session";
      readonly remote?: {
        readonly label: string;
        readonly disconnected: boolean;
      };
    };

/**
 * The device a chat runs on, in front of its folders. It offers the devices
 * added in Settings → Connections and not hidden there. Many of them scroll
 * inside the menu, while `Local` and `Manage connections…` stay put.
 */
export function DevicePicker(props: {
  readonly ssh: SshApi;
  readonly device: DevicePickerState;
  readonly disabled?: boolean;
  readonly onLocal: () => void;
  readonly onConnect: (connection: UiSshConnection) => void;
  readonly onManage: () => void;
}): ReactElement {
  const { device, ssh } = props;
  const [anchor, setAnchor] = useState<MenuAnchor>();
  const [connections, setConnections] = useState<readonly UiSshConnection[]>(
    [],
  );
  const [error, setError] = useState<string>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const reading = useRef(0);
  const close = useCallback((restoreFocus: boolean): void => {
    reading.current += 1;
    setAnchor(undefined);
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true });
  }, []);
  // Open with the chosen device in view, even deep in a long list.
  useLayoutEffect(() => {
    if (anchor) centerCurrentItem(listRef.current);
  }, [anchor]);

  const { remote } = device;
  const chosen = device.kind === "draft" ? device.remote?.target : undefined;
  const label = chosen
    ? sshAddress(chosen)
    : device.kind === "session" && device.remote
      ? device.remote.label
      : t("ssh.local");
  const Icon = remote ? Server : Laptop;
  const className = "ohb-workspace-picker ohb-device-picker";
  const content = (
    <>
      <Icon aria-hidden="true" size={14} />
      <span className="ohb-workspace-picker-name">{label}</span>
    </>
  );
  const name = t("ssh.label", { label });
  if (!ssh.available || device.kind === "session")
    return (
      <span
        className={`${className} is-static`}
        role="img"
        aria-label={name}
        title={label}
      >
        {content}
      </span>
    );

  const open = (): void => {
    const button = buttonRef.current;
    if (!button) return;
    if (anchor) {
      close(false);
      return;
    }
    const place = (): void => {
      const bounds = button.getBoundingClientRect();
      setAnchor({
        x: bounds.left,
        y: bounds.bottom + 6,
        aboveY: bounds.top - 6,
        alignRight: false,
      });
    };
    // Only reads the host's own files, so the menu waits for it.
    const ticket = ++reading.current;
    setError(undefined);
    ssh.request({ action: "list" }).then(
      (result) => {
        if (ticket !== reading.current) return;
        if (result.kind === "connections")
          setConnections(result.connections.filter(({ hidden }) => !hidden));
        place();
      },
      (cause: unknown) => {
        if (ticket !== reading.current) return;
        setConnections([]);
        setError(sshErrorText(cause));
        place();
      },
    );
  };
  const item = (
    text: string,
    ItemIcon: typeof Server,
    onClick: () => void,
    options: { readonly checked?: boolean; readonly pinned?: boolean } = {},
  ): ReactElement => (
    <button
      type="button"
      role="menuitem"
      aria-current={options.checked ? "true" : undefined}
      data-menu-filter={options.pinned ? "false" : undefined}
      title={text}
      onClick={() => {
        close(true);
        onClick();
      }}
    >
      <ItemIcon aria-hidden="true" size={14} />
      <span className="ohb-menu-item-text">{text}</span>
      {options.checked ? (
        <Check aria-hidden="true" className="ohb-menu-check" size={14} />
      ) : null}
    </button>
  );
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        aria-label={name}
        title={label}
        disabled={props.disabled}
        onClick={open}
      >
        {content}
      </button>
      {anchor ? (
        <Menu
          anchor={anchor}
          className="ohb-device-menu"
          filterable={connections.length >= FILTER_FROM}
          label={t("ssh.device")}
          focusSelector="[aria-current='true']"
          triggerRef={buttonRef}
          onClose={close}
        >
          {item(t("ssh.local"), Laptop, props.onLocal, {
            checked: !remote,
            pinned: true,
          })}
          {error || connections.length > 0 ? (
            <div className="ohb-menu-group-label" aria-hidden="true">
              SSH
            </div>
          ) : null}
          {error ? (
            <p className="ohb-menu-empty" role="alert">
              {error}
            </p>
          ) : null}
          <div
            ref={listRef}
            className="ohb-device-menu-list"
            role="group"
            aria-label="SSH"
          >
            {connections.map((connection) => (
              <Fragment key={connection.id}>
                {item(
                  sshAddress({
                    host: connection.label,
                    port: connection.port,
                  }),
                  Server,
                  () => {
                    props.onConnect(connection);
                  },
                  {
                    // The host writes a chosen target the way it lists one.
                    checked:
                      chosen?.host === connection.label &&
                      chosen.port === connection.port,
                  },
                )}
              </Fragment>
            ))}
          </div>
          {item(t("ssh.manage"), Settings2, props.onManage, { pinned: true })}
        </Menu>
      ) : null}
    </>
  );
}
