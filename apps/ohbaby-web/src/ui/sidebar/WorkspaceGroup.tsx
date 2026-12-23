import { useI18n } from "../../i18n/index.js";
import {
  Folder,
  FolderOpen,
  MoreHorizontal,
  Server,
  SquarePen,
} from "lucide-react";
import { type ReactElement, type ReactNode, useState } from "react";
import { IconButton } from "../shared/IconButton.js";
import { anchorBelow, type MenuAnchor } from "../shared/Menu.js";
import { WorkspaceMenu } from "./WorkspaceMenu.js";
import { SidebarCollapse } from "./SidebarCollapse.js";
import { workspaceLabel } from "../workspace/workspace-labels.js";

/**
 * A workspace heading and its sessions. The heading folds the group; hover
 * reveals New chat in the workspace and the workspace menu (Hide workspace).
 * A folder on an SSH device shows a server and the device's name instead.
 */
export function WorkspaceGroup(props: {
  readonly directory: string;
  /** The SSH device the folder is on. */
  readonly device?: string;
  /** The open session belongs to this workspace. */
  readonly current: boolean;
  readonly available: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onNewChat?: () => void;
  /** Absent for folders on SSH devices: they show while they have chats. */
  readonly onHide?: () => void;
  readonly children?: ReactNode;
}): ReactElement {
  const { t } = useI18n();
  const label = workspaceLabel(props.directory);
  const name = props.device
    ? t("sidebar.remote", { label, device: props.device })
    : label;
  const [menu, setMenu] = useState<{
    readonly anchor: MenuAnchor;
    readonly trigger: HTMLButtonElement;
  } | null>(null);
  return (
    <section
      className={`ohb-workspace-group${props.current ? " is-current" : ""}`}
    >
      <div className={`ohb-workspace-heading${menu ? " is-menu-open" : ""}`}>
        <button
          type="button"
          className="ohb-workspace-toggle"
          aria-expanded={props.expanded}
          title={
            !props.available
              ? t("sidebar.inaccessible", { label })
              : props.device
                ? `${props.device}\n${props.directory}`
                : props.directory
          }
          onClick={props.onToggle}
        >
          {/* The folder shows the fold state, like Codex and Cursor. */}
          {props.device ? (
            <Server
              aria-hidden="true"
              size={15}
              className="ohb-workspace-folder"
            />
          ) : props.expanded ? (
            <FolderOpen
              aria-hidden="true"
              size={15}
              className="ohb-workspace-folder"
            />
          ) : (
            <Folder
              aria-hidden="true"
              size={15}
              className="ohb-workspace-folder"
            />
          )}
          <span className="ohb-workspace-name">{label}</span>
          {props.device ? (
            <span className="ohb-device-name">{props.device}</span>
          ) : null}
        </button>
        <span className="ohb-workspace-actions">
          {props.onNewChat ? (
            <IconButton
              label={t("sidebar.createIn", { name })}
              onClick={props.onNewChat}
            >
              <SquarePen aria-hidden="true" size={13} />
            </IconButton>
          ) : null}
          {props.onHide ? (
            <IconButton
              label={t("sidebar.workspaceActions", { name: label })}
              onClick={(event) => {
                setMenu({
                  anchor: anchorBelow(event.currentTarget),
                  trigger: event.currentTarget,
                });
              }}
            >
              <MoreHorizontal aria-hidden="true" size={13} />
            </IconButton>
          ) : null}
        </span>
      </div>
      <SidebarCollapse open={props.expanded} variant="group">
        {props.children}
      </SidebarCollapse>
      {menu && props.onHide ? (
        <WorkspaceMenu
          anchor={menu.anchor}
          title={label}
          onHide={props.onHide}
          onClose={(restoreFocus) => {
            if (restoreFocus && menu.trigger.isConnected)
              menu.trigger.focus({ preventScroll: true });
            setMenu(null);
          }}
        />
      ) : null}
    </section>
  );
}
