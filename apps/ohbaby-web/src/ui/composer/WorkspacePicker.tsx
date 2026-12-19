import { Check, Folder, FolderPlus, Folders } from "lucide-react";
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import { type ReactElement, useLayoutEffect, useRef, useState } from "react";
import type { SidebarWorkspace } from "../../store/sidebar-groups.js";
import { Menu, type MenuAnchor } from "../shared/Menu.js";
import { workspaceLabel } from "../workspace/workspace-labels.js";

/**
 * The list shows this many rows before it scrolls; a longer one also gets the
 * menu's filter field (Menu contract). Keep in step with the list's
 * max-height in session.css.
 */
const VISIBLE_ROWS = 7;

/**
 * The chat's folders, right of the permission control in the composer:
 * folder icon, primary folder and how many more. For a draft with at most one
 * folder it opens a menu: No workspace, the known workspaces in the order
 * given (most recently used first), Open folder…, then Use multiple folders….
 * Several folders, or a chat that exists, go straight to the editing dialog,
 * so one click never replaces a whole selection. The middle list scrolls, so
 * the menu keeps its height however many workspaces there are. Changing it
 * never touches the composer text. When the workspace list could not be read,
 * the menu says so and offers Retry.
 */
export function WorkspacePicker(props: {
  /** Absent while an existing chat's folders are still unknown. */
  readonly selection: UiWorkspaceSelection | undefined;
  /** An existing chat: the button always opens the dialog. */
  readonly inSession?: boolean;
  readonly workspaces: readonly SidebarWorkspace[];
  readonly disabled?: boolean;
  readonly loadFailed?: boolean;
  readonly onChange: (directory: string | null) => void;
  readonly onOpenFolder: () => void;
  /** Opens the dialog that edits the whole selection. */
  readonly onEdit: () => void;
  readonly onRetry?: () => void;
}): ReactElement {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  // The order when the menu opened: rows never move under the pointer while
  // another chat's activity reorders the list. New workspaces join the end.
  const [openOrder, setOpenOrder] = useState<readonly string[]>([]);
  const value = props.selection?.workspaceDirectory ?? null;
  const more = props.selection?.additionalWorkspaceDirectories ?? [];
  const label = !props.selection
    ? "Workspace"
    : value === null
      ? "No workspace"
      : workspaceLabel(value);
  const opensDialog = props.inSession === true || more.length > 0;
  const rank = (directory: string): number => {
    const index = openOrder.indexOf(directory);
    return index === -1 ? openOrder.length : index;
  };
  const available = props.workspaces
    .filter((workspace) => workspace.available)
    .sort((a, b) => rank(a.directory) - rank(b.directory));
  // An older choice can sit below the fold: show it on open.
  useLayoutEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>("[aria-current='true']");
    if (!list || !row) return;
    list.scrollTop =
      row.offsetTop -
      list.offsetTop -
      (list.clientHeight - row.offsetHeight) / 2;
  }, [anchor]);
  const close = (restoreFocus: boolean): void => {
    setAnchor(null);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };
  const choose = (directory: string | null): void => {
    close(true);
    if (directory !== value) props.onChange(directory);
  };
  const item = (
    directory: string | null,
    text: string,
    title?: string,
  ): ReactElement => (
    <button
      key={directory ?? "recents"}
      role="menuitem"
      type="button"
      title={title}
      aria-current={directory === value ? "true" : undefined}
      onClick={() => {
        choose(directory);
      }}
    >
      <span>{text}</span>
      {directory === value ? <Check aria-hidden="true" size={13} /> : null}
    </button>
  );
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ohb-workspace-picker"
        aria-haspopup={opensDialog ? "dialog" : "menu"}
        aria-expanded={opensDialog ? undefined : anchor !== null}
        aria-label={`Workspace: ${label}${
          more.length === 0
            ? ""
            : `, ${String(more.length)} more ${more.length === 1 ? "folder" : "folders"}`
        }`}
        title={value === null ? undefined : [value, ...more].join("\n")}
        disabled={props.disabled === true || props.selection === undefined}
        onClick={(event) => {
          if (opensDialog) {
            props.onEdit();
            return;
          }
          const bounds = event.currentTarget.getBoundingClientRect();
          setOpenOrder(
            props.workspaces.map((workspace) => workspace.directory),
          );
          setAnchor({
            x: bounds.left,
            y: bounds.bottom + 6,
            aboveY: bounds.top - 6,
            alignRight: false,
          });
        }}
      >
        <Folder aria-hidden="true" size={14} />
        <span className="ohb-workspace-picker-name">{label}</span>
        {more.length > 0 ? (
          <span className="ohb-workspace-picker-more">
            +{String(more.length)}
          </span>
        ) : null}
      </button>
      {anchor ? (
        <Menu
          anchor={anchor}
          label="Choose a workspace"
          className="ohb-workspace-picker-menu"
          filterable={available.length > VISIBLE_ROWS}
          onClose={close}
        >
          {item(null, "No workspace")}
          <div ref={listRef} className="ohb-workspace-picker-list">
            {available.map((workspace) =>
              item(
                workspace.directory,
                workspaceLabel(workspace.directory),
                workspace.directory,
              ),
            )}
          </div>
          {props.loadFailed ? (
            <button
              role="menuitem"
              type="button"
              className="ohb-workspace-picker-error"
              onClick={() => {
                close(true);
                props.onRetry?.();
              }}
            >
              <span>Workspaces could not be loaded. Retry</span>
            </button>
          ) : null}
          <div className="ohb-menu-separator" role="separator" />
          <button
            role="menuitem"
            type="button"
            data-menu-filter="false"
            onClick={() => {
              close(false);
              props.onOpenFolder();
            }}
          >
            <FolderPlus aria-hidden="true" size={13} />
            <span>Open folder…</span>
          </button>
          <button
            role="menuitem"
            type="button"
            data-menu-filter="false"
            onClick={() => {
              // The dialog returns focus to whatever had it: the button.
              close(true);
              props.onEdit();
            }}
          >
            <Folders aria-hidden="true" size={13} />
            <span>Use multiple folders…</span>
          </button>
        </Menu>
      ) : null}
    </>
  );
}
