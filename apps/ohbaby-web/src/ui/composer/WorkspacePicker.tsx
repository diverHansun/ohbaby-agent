import { Check, ChevronDown, Folder, FolderPlus } from "lucide-react";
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
 * The draft's workspace choice above the composer card (05 WorkspacePicker):
 * No workspace, the known workspaces in the order given (most recently used
 * first), then Open folder…. The middle list scrolls, so the menu keeps its
 * height however many workspaces there are. Changing it never touches the
 * composer text. When the workspace list could not be read, the menu says so
 * and offers Retry.
 */
export function WorkspacePicker(props: {
  readonly value: string | null;
  readonly workspaces: readonly SidebarWorkspace[];
  readonly disabled?: boolean;
  readonly loadFailed?: boolean;
  readonly onChange: (directory: string | null) => void;
  readonly onOpenFolder: () => void;
  readonly onRetry?: () => void;
}): ReactElement {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  // The order when the menu opened: rows never move under the pointer while
  // another chat's activity reorders the list. New workspaces join the end.
  const [openOrder, setOpenOrder] = useState<readonly string[]>([]);
  const label =
    props.value === null ? "No workspace" : workspaceLabel(props.value);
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
    if (directory !== props.value) props.onChange(directory);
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
      aria-current={directory === props.value ? "true" : undefined}
      onClick={() => {
        choose(directory);
      }}
    >
      <span>{text}</span>
      {directory === props.value ? (
        <Check aria-hidden="true" size={13} />
      ) : null}
    </button>
  );
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="ohb-workspace-slot ohb-workspace-picker"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={`Workspace: ${label}`}
        title={props.value ?? undefined}
        disabled={props.disabled}
        onClick={(event) => {
          const bounds = event.currentTarget.getBoundingClientRect();
          setOpenOrder(
            props.workspaces.map((workspace) => workspace.directory),
          );
          setAnchor({
            x: bounds.left,
            y: bounds.bottom + 4,
            aboveY: bounds.top - 4,
            alignRight: false,
          });
        }}
      >
        <Folder aria-hidden="true" size={14} />
        <span>{label}</span>
        <ChevronDown aria-hidden="true" size={13} />
      </button>
      {anchor ? (
        <Menu
          anchor={anchor}
          label="Choose a workspace"
          title="Workspace"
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
        </Menu>
      ) : null}
    </>
  );
}
