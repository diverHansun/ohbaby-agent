import { useI18n } from "../../i18n/index.js";
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Download,
  FolderInput,
  FolderMinus,
  FolderPlus,
  Check,
  Pencil,
  Pin,
  Split,
  Trash2,
} from "lucide-react";
import { type ReactElement, useState } from "react";
import type { SidebarWorkspace } from "../../store/sidebar-groups.js";
import { workspaceLabel } from "../workspace/workspace-labels.js";
import { Menu, type MenuAnchor } from "../shared/Menu.js";

export type SessionExportFormat = "html" | "jsonl";
export type SessionMenuAnchor = MenuAnchor;

/** Session row actions. Export switches the menu to a format list in place. */
export function SessionMenu(props: {
  readonly anchor: SessionMenuAnchor;
  readonly pinned: boolean;
  readonly title: string;
  /** The chat is running or awaiting approval, so it cannot be archived or deleted. */
  readonly busy: boolean;
  readonly workspaceDirectory: string | null;
  readonly workspaces: readonly SidebarWorkspace[];
  /** Absent for a chat on an SSH device this page cannot manage. */
  readonly onMove?: (directory: string | null) => void;
  /**
   * Only for a chat on an SSH device: picks and confirms a folder there. The
   * chat stays on the device, so it can't leave its workspace.
   */
  readonly onChooseFolder?: (startDirectory?: string) => void;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly onPin: () => void;
  /** Turns the row title into an input. */
  readonly onRename: () => void;
  readonly onArchive: () => void;
  /** Asks for confirmation before deleting permanently. */
  readonly onDelete: () => void;
  /** Starts a new chat from this one's latest answer. */
  readonly onFork: () => void;
  readonly onExport: (format: SessionExportFormat) => void;
}): ReactElement {
  const { t } = useI18n();
  const [level, setLevel] = useState<"main" | "export" | "workspace">("main");
  // Returning from the format list puts focus back on Export… (one level per Escape).
  const [returned, setReturned] = useState<"export" | "workspace" | null>(null);
  const back = (): void => {
    setReturned(level === "workspace" ? "workspace" : "export");
    setLevel("main");
  };
  if (level === "workspace") {
    return (
      <Menu
        anchor={props.anchor}
        label={t("sidebar.move")}
        title={t("sidebar.move")}
        level="workspace"
        className="ohb-session-menu is-compact is-nested"
        filterable={props.workspaces.length > 8}
        onClose={props.onClose}
        onEscape={back}
      >
        <button
          role="menuitem"
          type="button"
          className="ohb-menu-back"
          data-menu-filter="false"
          onClick={back}
        >
          <ChevronLeft aria-hidden="true" size={13} />
          <span>{t("sidebar.move")}</span>
        </button>
        {props.workspaces.map((workspace) => (
          <button
            key={workspace.directory}
            role="menuitem"
            type="button"
            title={workspace.directory}
            disabled={
              !workspace.available ||
              workspace.directory === props.workspaceDirectory
            }
            onClick={() => {
              if (workspace.unconfirmed)
                props.onChooseFolder?.(workspace.directory);
              else props.onMove?.(workspace.directory);
            }}
          >
            {workspace.directory === props.workspaceDirectory ? (
              <Check aria-hidden="true" size={13} />
            ) : null}
            <span>{workspaceLabel(workspace.directory)}</span>
            {workspace.directory === props.workspaceDirectory ? (
              <small>{t("sidebar.current")}</small>
            ) : !workspace.available ? (
              <small>{t("sidebar.unavailable")}</small>
            ) : null}
          </button>
        ))}
        {props.onChooseFolder ? (
          <>
            <div className="ohb-menu-separator" role="separator" />
            <button
              role="menuitem"
              type="button"
              aria-haspopup="dialog"
              data-menu-filter="false"
              onClick={() => {
                props.onChooseFolder?.();
              }}
            >
              <FolderPlus aria-hidden="true" size={13} />
              <span>{t("sidebar.folder")}</span>
            </button>
          </>
        ) : props.workspaceDirectory !== null ? (
          <>
            <div className="ohb-menu-separator" role="separator" />
            <button
              role="menuitem"
              type="button"
              data-menu-filter="false"
              onClick={() => {
                props.onMove?.(null);
              }}
            >
              <FolderMinus aria-hidden="true" size={13} />
              <span>{t("sidebar.removeWorkspace")}</span>
            </button>
          </>
        ) : null}
      </Menu>
    );
  }
  if (level === "export") {
    return (
      <Menu
        anchor={props.anchor}
        label={t("sidebar.format")}
        title={t("sidebar.exportFile", { name: props.title })}
        level="export"
        className="ohb-session-menu is-compact is-nested"
        onClose={props.onClose}
        onEscape={back}
      >
        <button
          role="menuitem"
          type="button"
          className="ohb-menu-back"
          onClick={back}
        >
          <ChevronLeft aria-hidden="true" size={13} />
          <span>{t("sidebar.export")}</span>
        </button>
        <button
          role="menuitem"
          type="button"
          onClick={() => {
            props.onExport("html");
          }}
        >
          <span>HTML</span>
        </button>
        <button
          role="menuitem"
          type="button"
          onClick={() => {
            props.onExport("jsonl");
          }}
        >
          <span>JSONL</span>
        </button>
      </Menu>
    );
  }
  return (
    <Menu
      anchor={props.anchor}
      label={t("sidebar.actions", { name: props.title })}
      title={props.title}
      level="main"
      className="ohb-session-menu is-compact"
      {...(returned ? { focusSelector: `[data-menu-item='${returned}']` } : {})}
      onClose={props.onClose}
    >
      <button
        role="menuitem"
        type="button"
        data-menu-shortcut="p"
        onClick={props.onPin}
      >
        <Pin
          aria-hidden="true"
          className="ohb-pin-icon"
          size={13}
          strokeWidth={1.75}
        />
        <span>{props.pinned ? t("sidebar.unpin") : t("sidebar.pin")}</span>
      </button>
      <button
        role="menuitem"
        type="button"
        data-menu-shortcut="r"
        onClick={props.onRename}
      >
        <Pencil aria-hidden="true" size={13} strokeWidth={1.75} />
        <span>{t("common.rename")}</span>
      </button>
      {props.onMove ? (
        <button
          role="menuitem"
          type="button"
          aria-haspopup="menu"
          data-menu-item="workspace"
          data-menu-shortcut="m"
          onClick={() => {
            setLevel("workspace");
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") {
              event.preventDefault();
              setLevel("workspace");
            }
          }}
        >
          <FolderInput aria-hidden="true" size={13} />
          <span>{t("sidebar.move")}…</span>
          <ChevronRight
            aria-hidden="true"
            className="ohb-menu-arrow"
            size={13}
          />
        </button>
      ) : null}
      <button
        role="menuitem"
        type="button"
        aria-haspopup="menu"
        data-menu-item="export"
        data-menu-shortcut="e"
        onClick={() => {
          setLevel("export");
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            setLevel("export");
          }
        }}
      >
        <Download aria-hidden="true" size={13} />
        <span>{t("sidebar.export")}…</span>
        <ChevronRight aria-hidden="true" className="ohb-menu-arrow" size={13} />
      </button>
      <button
        role="menuitem"
        type="button"
        data-menu-shortcut="f"
        onClick={props.onFork}
      >
        <Split aria-hidden="true" className="ohb-fork-icon" size={13} />
        <span>{t("sidebar.fork")}</span>
      </button>
      <div className="ohb-menu-separator" role="separator" />
      <button
        role="menuitem"
        type="button"
        data-menu-shortcut="a"
        disabled={props.busy}
        title={props.busy ? t("sidebar.beforeArchive") : undefined}
        onClick={props.onArchive}
      >
        <Archive aria-hidden="true" size={13} />
        <span>{t("sidebar.archive")}</span>
        {props.busy ? <small>{t("panel.running")}</small> : null}
      </button>
      <button
        role="menuitem"
        type="button"
        className="is-danger"
        aria-haspopup="dialog"
        disabled={props.busy}
        title={props.busy ? t("sidebar.beforeDelete") : undefined}
        onClick={props.onDelete}
      >
        <Trash2 aria-hidden="true" size={13} />
        <span>{t("common.delete")}</span>
        {props.busy ? <small>{t("panel.running")}</small> : null}
      </button>
    </Menu>
  );
}
