import type { ReactElement } from "react";
import { EyeOff } from "lucide-react";
import { Menu, type MenuAnchor } from "../shared/Menu.js";

/** Workspace visibility affects the sidebar; the open conversation stays usable. */
export function WorkspaceMenu(props: {
  readonly anchor: MenuAnchor;
  readonly title: string;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly onHide: () => void;
}): ReactElement {
  return (
    <Menu
      anchor={props.anchor}
      label={`Actions for ${props.title}`}
      title={props.title}
      className="is-compact"
      onClose={props.onClose}
    >
      <button
        role="menuitem"
        type="button"
        onClick={() => {
          props.onClose(true);
          props.onHide();
        }}
      >
        <EyeOff aria-hidden="true" size={13} />
        <span>Hide workspace</span>
      </button>
    </Menu>
  );
}
