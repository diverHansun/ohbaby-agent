import { Copy, SquareArrowOutUpRight } from "lucide-react";
import type {
  DirectoryEntry,
  ExternalOpenAppId,
  ExternalOpenCapabilities,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { Menu, type MenuAnchor, MenuSubmenu } from "../../shared/Menu.js";
import { absolutePath } from "./file-paths.js";
import { fileManagerName } from "./use-files-panel.js";

/**
 * A tree entry's menu (03 §4.3): “Open in” and “Copy”, each a second level.
 * “Open in” lists only the apps this machine has and disappears when there
 * are none, such as for a remote browser.
 */
export function FileMenu(props: {
  readonly anchor: MenuAnchor;
  readonly entry: DirectoryEntry;
  /** The root folder's path as the daemon lists it (06 §5). */
  readonly rootPath: string;
  readonly targets?: ExternalOpenCapabilities;
  readonly onOpenIn: (target: ExternalOpenAppId, label: string) => void;
  readonly onCopy: (text: string) => void;
  readonly onClose: (restoreFocus: boolean) => void;
}): ReactElement {
  const { entry } = props;
  const fileManager = fileManagerName(props.targets);
  const apps: readonly { id: ExternalOpenAppId; label: string }[] = [
    ...(fileManager ? [{ id: "reveal" as const, label: fileManager }] : []),
    ...(props.targets?.editors ?? []),
  ];
  const copies = [
    { label: "Absolute path", text: absolutePath(props.rootPath, entry.path) },
    { label: "Relative path", text: entry.path },
    { label: "Filename", text: entry.name },
  ];
  const item = (label: string, run: () => void): ReactElement => (
    <button
      key={label}
      role="menuitem"
      type="button"
      onClick={() => {
        run();
        props.onClose(true);
      }}
    >
      <span className="ohb-menu-item-text">{label}</span>
    </button>
  );
  return (
    <Menu
      anchor={props.anchor}
      label={`Actions for ${entry.name}`}
      title={entry.name}
      className="ohb-file-menu"
      onClose={props.onClose}
    >
      {apps.length > 0 ? (
        <MenuSubmenu
          label="Open in"
          icon={<SquareArrowOutUpRight aria-hidden="true" size={13} />}
        >
          {apps.map((app) =>
            item(app.label, () => {
              props.onOpenIn(app.id, app.label);
            }),
          )}
        </MenuSubmenu>
      ) : null}
      <MenuSubmenu label="Copy" icon={<Copy aria-hidden="true" size={13} />}>
        {copies.map((copy) =>
          item(copy.label, () => {
            props.onCopy(copy.text);
          }),
        )}
      </MenuSubmenu>
    </Menu>
  );
}
