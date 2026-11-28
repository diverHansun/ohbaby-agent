import { Check, ChevronDown, Files, Folder } from "lucide-react";
import type { FileRoot } from "ohbaby-sdk";
import { type ReactElement, useRef, useState } from "react";
import { Menu, type MenuAnchor } from "../../shared/Menu.js";

/**
 * The tree's root: “folder icon, name, chevron” opening a two-item menu
 * (03 §4.2). Without a project it is a plain title, never a disabled option.
 */
export function RootPicker(props: {
  readonly root: FileRoot;
  /** The project folder's name; absent when the chat has no project. */
  readonly workspaceName?: string;
  readonly onSelect: (root: FileRoot) => void;
}): ReactElement {
  const [anchor, setAnchor] = useState<MenuAnchor>();
  const trigger = useRef<HTMLButtonElement>(null);
  const { workspaceName } = props;
  if (workspaceName === undefined)
    return (
      <div className="ohb-root-picker is-static">
        <Files aria-hidden="true" size={15} />
        <span className="ohb-root-picker-name">Session files</span>
      </div>
    );
  const close = (restoreFocus: boolean): void => {
    setAnchor(undefined);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  const options = [
    {
      root: "workspace" as const,
      label: workspaceName,
      detail: "Workspace",
      Icon: Folder,
    },
    { root: "session" as const, label: "Session files", Icon: Files },
  ];
  const shown = props.root === "workspace" ? options[0] : options[1];
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="ohb-root-picker"
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        title={shown.label}
        onClick={(event) => {
          if (anchor) {
            close(false);
            return;
          }
          const bounds = event.currentTarget.getBoundingClientRect();
          setAnchor({
            x: bounds.left,
            y: bounds.bottom + 4,
            aboveY: bounds.top - 4,
            alignRight: false,
          });
        }}
      >
        <shown.Icon aria-hidden="true" size={15} />
        <span className="ohb-root-picker-name">{shown.label}</span>
        <ChevronDown
          aria-hidden="true"
          size={13}
          className="ohb-root-picker-chevron"
        />
      </button>
      {anchor ? (
        <Menu
          anchor={anchor}
          label="Show files from"
          className="ohb-root-menu"
          focusSelector="[aria-current='true']"
          triggerRef={trigger}
          onClose={close}
        >
          {options.map((option) => {
            const current = option.root === props.root;
            return (
              <button
                key={option.root}
                type="button"
                role="menuitem"
                aria-current={current ? "true" : undefined}
                onClick={() => {
                  props.onSelect(option.root);
                  close(true);
                }}
              >
                <option.Icon aria-hidden="true" size={14} />
                <span className="ohb-menu-item-text">{option.label}</span>
                {option.detail ? (
                  <span className="ohb-root-menu-detail">{option.detail}</span>
                ) : null}
                <Check
                  aria-hidden="true"
                  size={14}
                  className="ohb-menu-check"
                  style={{ visibility: current ? "visible" : "hidden" }}
                />
              </button>
            );
          })}
        </Menu>
      ) : null}
    </>
  );
}
