import { useI18n } from "../../../i18n/index.js";
import { Copy, SquareArrowOutUpRight } from "lucide-react";
import type { ExternalOpenAppId, ExternalOpenCapabilities } from "ohbaby-sdk";
import type { ReactElement, RefObject } from "react";
import { Menu, type MenuAnchor, MenuSubmenu } from "../../shared/Menu.js";
import { fileManagerName } from "./use-files-panel.js";

/**
 * The tree and preview menu: “Open in” and “Copy”, each a second level.
 * “Open in” lists only the apps this machine has and disappears when there
 * are none, such as for a remote browser.
 */
export function FileMenu(props: {
  readonly anchor: MenuAnchor;
  readonly triggerRef?: RefObject<HTMLElement | null>;
  readonly name: string;
  readonly absolutePath: string;
  readonly relativePath?: string;
  readonly targets?: ExternalOpenCapabilities;
  readonly onOpenIn: (target: ExternalOpenAppId, label: string) => void;
  readonly onCopy: (text: string) => void;
  readonly onClose: (restoreFocus: boolean) => void;
}): ReactElement {
  const { t } = useI18n();
  const fileManager = fileManagerName(props.targets);
  const apps: readonly { id: ExternalOpenAppId; label: string }[] = [
    ...(fileManager ? [{ id: "reveal" as const, label: fileManager }] : []),
    ...(props.targets?.editors ?? []),
  ];
  const copies = [
    { label: t("panel.absolute"), text: props.absolutePath },
    ...(props.relativePath === undefined
      ? []
      : [{ label: t("panel.relative"), text: props.relativePath }]),
    { label: t("panel.filename"), text: props.name },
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
      triggerRef={props.triggerRef}
      label={t("sidebar.actions", { name: props.name })}
      title={props.name}
      className="is-compact"
      onClose={props.onClose}
    >
      {apps.length > 0 ? (
        <MenuSubmenu
          label={t("panel.openIn")}
          icon={<SquareArrowOutUpRight aria-hidden="true" size={13} />}
        >
          {apps.map((app) =>
            item(app.label, () => {
              props.onOpenIn(app.id, app.label);
            }),
          )}
        </MenuSubmenu>
      ) : null}
      <MenuSubmenu
        label={t("common.copy")}
        icon={<Copy aria-hidden="true" size={13} />}
      >
        {copies.map((copy) =>
          item(copy.label, () => {
            props.onCopy(copy.text);
          }),
        )}
      </MenuSubmenu>
    </Menu>
  );
}
