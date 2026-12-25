import { useI18n } from "../../../i18n/index.js";
import { Check, ChevronDown, Files, Folder } from "lucide-react";
import { type ReactElement, useRef, useState } from "react";
import { Menu, type MenuAnchor } from "../../shared/Menu.js";
import { distinctWorkspaceLabels } from "../../workspace/workspace-labels.js";
import { selectedFolders } from "./file-paths.js";
import { type FilesPlace, samePlace } from "./files-tab.js";

/**
 * The tree's root: “folder icon, name, chevron” opening a menu of the chat's
 * folders, the primary one (marked Workspace) first, then Session files
 * (03 §4.2). Same-named folders show the parents that tell them apart; the
 * full path is the tooltip. Choosing one only changes what is browsed.
 * Without a project it is a plain title, never a disabled option.
 */
export function RootPicker(props: {
  readonly place: FilesPlace;
  readonly draft?: boolean;
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly onSelect: (place: FilesPlace) => void;
}): ReactElement {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<MenuAnchor>();
  const trigger = useRef<HTMLButtonElement>(null);
  const folders = selectedFolders(props);
  if (folders.length === 0)
    return (
      <div className="ohb-root-picker is-static">
        <Files aria-hidden="true" size={15} />
        <span className="ohb-root-picker-name">{t("panel.sessionFiles")}</span>
      </div>
    );
  const close = (restoreFocus: boolean): void => {
    setAnchor(undefined);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  const labels = distinctWorkspaceLabels(folders);
  const options: readonly {
    readonly place: FilesPlace;
    readonly label: string;
    readonly title?: string;
    readonly detail?: string;
    readonly Icon: typeof Folder;
  }[] = [
    ...folders.map((folder, index) => ({
      place: { root: "workspace" as const, workspace: folder },
      label: labels.get(folder) ?? folder,
      title: folder,
      ...(index === 0 ? { detail: t("panel.workspace") } : {}),
      Icon: Folder,
    })),
    ...(props.draft
      ? []
      : [
          {
            place: { root: "session" as const },
            label: t("panel.sessionFiles"),
            Icon: Files,
          },
        ]),
  ];
  const shown =
    options.find((option) => samePlace(option.place, props.place)) ??
    (props.place.workspace
      ? {
          place: props.place,
          label: props.place.workspace,
          title: props.place.workspace,
          Icon: Folder,
        }
      : options[0]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="ohb-root-picker"
        aria-haspopup="menu"
        aria-expanded={anchor !== undefined}
        title={shown.title ?? shown.label}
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
          label={t("panel.showFiles")}
          className="ohb-root-menu"
          focusSelector="[aria-current='true']"
          triggerRef={trigger}
          onClose={close}
        >
          {options.map((option) => {
            const current = option === shown;
            return (
              <button
                key={option.place.workspace ?? option.place.root}
                type="button"
                role="menuitem"
                title={option.title}
                aria-current={current ? "true" : undefined}
                onClick={() => {
                  props.onSelect(option.place);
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
