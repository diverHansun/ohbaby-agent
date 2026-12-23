import { useI18n } from "../../i18n/index.js";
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
  const { t } = useI18n();
  return (
    <Menu
      anchor={props.anchor}
      label={t("sidebar.actions", { name: props.title })}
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
        <span>{t("sidebar.hide")}</span>
      </button>
    </Menu>
  );
}
