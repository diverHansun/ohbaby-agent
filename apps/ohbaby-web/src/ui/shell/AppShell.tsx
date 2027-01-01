import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import { isNarrowViewport, useNarrowViewport } from "../shared/viewport.js";
import {
  initialSidebarOpen,
  rememberSidebarOpen,
} from "./sidebar-preference.js";

/**
 * Sidebar, main area and the optional right panel. Owns only the sidebar's open
 * state; on narrow windows the sidebar becomes a drawer over the main area and
 * the right panel covers the main area (03 §4.9).
 */
export function AppShell(props: {
  /**
   * `close` collapses the sidebar; `dismissDrawer` closes it only while it is a
   * drawer (narrow windows), for actions that move the user to the main area.
   * `mainCovered`: something hides the main area, so nothing in it is read.
   */
  readonly renderSidebar: (
    close: () => void,
    dismissDrawer: () => void,
    mainCovered: boolean,
  ) => ReactNode;
  readonly renderHeader: (
    sidebarOpen: boolean,
    openSidebar: () => void,
  ) => ReactNode;
  readonly main: ReactNode;
  /** The right panel; undefined while it is closed. */
  readonly aside?: ReactNode;
  /** The panel only prepares a page unseen; the chat stays as if it were closed. */
  readonly asidePreparing?: boolean;
  /** The right panel covers the main area, like a maximized pane. */
  readonly asideExpanded?: boolean;
  readonly overlays?: ReactNode;
  /** Covers everything and makes it inert, e.g. while the services are gone. */
  readonly blocking?: ReactNode;
  readonly onSearch?: () => void;
}): ReactElement {
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const narrow = useNarrowViewport();
  const setOpen = useCallback((open: boolean): void => {
    setSidebarOpen(open);
    rememberSidebarOpen(open);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
  }, [setOpen]);
  const open = useCallback(() => {
    setOpen(true);
  }, [setOpen]);
  const dismissDrawer = useCallback(() => {
    if (isNarrowViewport()) close();
  }, [close]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent): void => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "k" ||
        event.altKey ||
        event.repeat
      )
        return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      // The search card is centered over the page; the sidebar stays as is.
      props.onSearch?.();
    };
    document.addEventListener("keydown", shortcut);
    return (): void => {
      document.removeEventListener("keydown", shortcut);
    };
  }, [props.onSearch]);
  const asideOpen = props.aside !== undefined && props.asidePreparing !== true;
  const blocked = props.blocking !== undefined && props.blocking !== null;
  // Below 1024px or when expanded the right panel covers the chat.
  const mainCovered =
    blocked || (asideOpen && (narrow || props.asideExpanded === true));
  return (
    <div
      className={`ohb-shell${sidebarOpen ? " is-sidebar-open" : ""}${asideOpen && props.asideExpanded ? " is-aside-expanded" : ""}`}
    >
      <div className="ohb-shell-sidebar" inert={!sidebarOpen || blocked}>
        {props.renderSidebar(close, dismissDrawer, mainCovered)}
      </div>
      {sidebarOpen ? (
        <div
          className="ohb-shell-scrim"
          aria-hidden="true"
          onClick={dismissDrawer}
        />
      ) : null}
      {/* Keep focus out of what is hidden. */}
      <main className="ohb-shell-main" inert={mainCovered}>
        {props.renderHeader(sidebarOpen, open)}
        {props.main}
      </main>
      {/* Always wrapped, so blocking never remounts the panel or its pages. */}
      <div className="ohb-shell-rest" inert={blocked}>
        {props.aside}
        {props.overlays}
      </div>
      {props.blocking}
    </div>
  );
}
