import { useI18n } from "../../i18n/index.js";
import { ArrowLeft, X } from "lucide-react";
import type { ReactElement } from "react";
import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { focusableIn, trapTab } from "../shared/focus-trap.js";
import { IconButton } from "../shared/IconButton.js";
import { isPhoneViewport } from "../shared/viewport.js";
import type { SshApi } from "../../runtime/index.js";
import { GeneralSection } from "./GeneralSection.js";
import { AboutSection } from "./AboutSection.js";
import {
  ArchivedSection,
  type ArchivedSessionsApi,
} from "./ArchivedSection.js";
import { ConnectionsSection } from "./ConnectionsSection.js";
import { McpSection } from "./mcp/McpSection.js";
import { MemorySection } from "./MemorySection.js";
import { ModelsSection } from "./ModelsSection.js";
import { SearchSection } from "./SearchSection.js";
import { SkillsSection } from "./SkillsSection.js";
import { sectionLabel, type SettingsSection } from "./sections.js";
import { SettingsNav } from "./SettingsNav.js";
import type { SettingsDialogState } from "./useSettingsDialog.js";

/**
 * The settings dialog (D2, 03 §4.7): section navigation on the left, the
 * section on the right, × at the top. It is modal (focus moves in, Tab stays
 * inside, the page behind is inert) and closes with × or Escape, never with a
 * click on the scrim. Closing hides it so an unsaved edit survives until the
 * user switches section or reloads. Nothing about it is written to the URL.
 */
export function SettingsDialog(props: {
  readonly settings: SettingsLayer;
  readonly archive: ArchivedSessionsApi;
  readonly ssh: SshApi;
  readonly state: SettingsDialogState;
  readonly onClose: () => void;
  readonly onSelectSection: (section: SettingsSection) => void;
  readonly onShowNav: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { state } = props;
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  returnFocus.current = state.returnFocus;

  useLayoutEffect(() => {
    if (!state.open) return;
    const shell = document.querySelector(".ohb-shell");
    const wasInert = shell?.hasAttribute("inert") ?? false;
    shell?.setAttribute("inert", "");
    const dialog = dialogRef.current;
    if (dialog) {
      // Desktop: the current section in the nav. A phone showing one
      // section: its first control, else Close.
      const current = dialog.querySelector<HTMLElement>(
        ".ohb-settings-nav [aria-current='page']",
      );
      const target =
        current && (!isPhoneViewport() || state.pane === "nav")
          ? current
          : (focusableIn(dialog).find(
              (element) => element.closest(".ohb-settings-content") !== null,
            ) ?? dialog.querySelector<HTMLElement>(".ohb-settings-close"));
      target?.focus({ preventScroll: true });
    }
    return (): void => {
      if (!wasInert) shell?.removeAttribute("inert");
    };
  }, [state.open]);

  // A focused control that unmounts (Save leaving the editor, a removed row)
  // drops focus to <body>, where Escape and the Tab trap stop working.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!state.open || !dialog) return;
    const recover = (): void => {
      setTimeout(() => {
        if (document.activeElement === document.body)
          dialog.focus({ preventScroll: true });
      }, 0);
    };
    dialog.addEventListener("focusout", recover);
    return (): void => {
      dialog.removeEventListener("focusout", recover);
    };
  }, [state.open]);

  // Focus goes back after the commit: the dialog only hides, and React
  // restores the focus it saw before a commit once mutations are done.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (state.open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;
    const previous = returnFocus.current;
    // The trigger may sit in a collapsed (inert) sidebar by now.
    if (previous?.isConnected && !previous.closest("[inert]"))
      previous.focus({ preventScroll: true });
  }, [state.open]);

  const label = sectionLabel(state.section, t);

  return createPortal(
    <div className="ohb-settings-layer" hidden={!state.open}>
      <div className="ohb-settings-scrim" aria-hidden="true" />
      <section
        ref={dialogRef}
        className="ohb-settings-dialog"
        data-pane={state.pane}
        role="dialog"
        aria-modal={state.open ? "true" : undefined}
        aria-labelledby={titleId}
        // A click on plain text then focuses the dialog, not <body>, so
        // Escape and the Tab trap keep working.
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            props.onClose();
            return;
          }
          trapTab(event, dialogRef.current);
        }}
      >
        <header className="ohb-settings-header">
          <IconButton
            label={t("settings.all")}
            className="ohb-settings-back"
            onClick={props.onShowNav}
          >
            <ArrowLeft aria-hidden="true" size={16} />
          </IconButton>
          <h1 id={titleId}>
            <span className="ohb-settings-title-root">
              {t("settings.title")}
            </span>
            <span className="ohb-settings-title-section">{label}</span>
          </h1>
          <IconButton
            label={t("settings.close")}
            className="ohb-settings-close"
            onClick={props.onClose}
          >
            <X aria-hidden="true" size={16} />
          </IconButton>
        </header>
        <div className="ohb-settings-body">
          <SettingsNav
            current={state.section}
            onSelect={props.onSelectSection}
          />
          <div className="ohb-settings-content" key={state.resetKey}>
            <Section
              section={state.section}
              settings={props.settings}
              archive={props.archive}
              ssh={props.ssh}
              visible={state.open}
            />
          </div>
        </div>
      </section>
    </div>,
    document.body,
  );
}

/** Only the current section is mounted, so switching drops a half-done edit. */
function Section(props: {
  readonly section: SettingsSection;
  readonly settings: SettingsLayer;
  readonly archive: ArchivedSessionsApi;
  readonly ssh: SshApi;
  readonly visible: boolean;
}): ReactElement {
  const { settings, visible } = props;
  switch (props.section) {
    case "general":
      return <GeneralSection />;
    case "models":
      return <ModelsSection settings={settings} visible={visible} />;
    case "memory":
      return <MemorySection settings={settings} visible={visible} />;
    case "mcp":
      return <McpSection settings={settings} visible={visible} />;
    case "skills":
      return <SkillsSection settings={settings} visible={visible} />;
    case "search":
      return <SearchSection settings={settings} visible={visible} />;
    case "connections":
      return <ConnectionsSection ssh={props.ssh} visible={visible} />;
    case "archived":
      return <ArchivedSection archive={props.archive} visible={visible} />;
    case "about":
      return <AboutSection settings={settings} visible={visible} />;
  }
}
