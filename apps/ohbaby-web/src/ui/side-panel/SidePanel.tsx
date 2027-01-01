import { useI18n } from "../../i18n/index.js";
import { Maximize2, Minimize2, PanelRight, Plus, X } from "lucide-react";
import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";
import { IconButton } from "../shared/IconButton.js";
import { isNarrowViewport } from "../shared/viewport.js";
import {
  SIDE_PANEL_MAX_WIDTH,
  SIDE_PANEL_MIN_WIDTH,
} from "./side-panel-preference.js";
import {
  LAUNCHABLE_KINDS,
  SIDE_PAGES,
  sideTabLabel,
  type LaunchableKind,
  type ServerPageKind,
  type SidePageTab,
  type SidePanelTab,
} from "./side-pages.js";
import { SidePanelLauncher } from "./SidePanelLauncher.js";
import type { SidePanelControls } from "./use-side-panel.js";
import { useTabDrag } from "./use-tab-drag.js";

const KEYBOARD_STEP = 24;
const SELECTED_TAB = '[role="tab"][aria-selected="true"]';
const FIRST_TILE = ".ohb-side-panel-launcher button:not(:disabled)";

/**
 * The right panel (03 §4.9): tabs, a New tab button, a resize handle, an
 * expand toggle and the launcher. It is rendered only while open, so
 * collapsing it unmounts the pages and releases their reads; tab state stays
 * with the caller. While `controls.preparing` is set it is there but unseen and
 * inert; opening then only changes its class, so the page inside goes on.
 */
export function SidePanel(props: {
  readonly controls: SidePanelControls;
  readonly renderPage: (tab: SidePageTab) => ReactNode;
  /** Called after the panel closes itself, so the caller can move focus back. */
  readonly onClosed?: () => void;
  /**
   * The user opened the panel, so focus moves into it; otherwise Escape below
   * 1024px would reach nothing. A page revealed from the chat leaves focus alone.
   */
  readonly focusOnOpen?: boolean;
  /**
   * Terminals open only once the server created one (D1); `replaceId` is the
   * New tab it was picked in.
   */
  readonly onNewTerminal?: (replaceId?: string) => void;
  /** Terminal tabs close through the server and may ask first (D7). */
  readonly onCloseTerminal?: (
    tab: Extract<SidePanelTab, { kind: "terminal" }>,
    remove: (id: string) => void,
  ) => void;
  /** Side chats open only once the server made one. */
  readonly onNewSideChat?: (replaceId?: string) => void;
  /** The page the server is making now. */
  readonly creating?: ServerPageKind;
  /** Why a side chat cannot be opened now; its tile is dimmed. */
  readonly sideChatUnavailable?: string;
  /** Why pages of this computer cannot be opened: the chat is elsewhere. */
  readonly localUnavailable?: string;
  readonly onRestore?: () => void;
  /** Closing a side chat deletes it; the tab leaves at once. */
  readonly onCloseSideChat?: (
    tab: Extract<SidePanelTab, { kind: "sideChat" }>,
    remove: (id: string) => void,
  ) => void;
}): ReactElement {
  const { t } = useI18n();
  const { preparing } = props.controls;
  const {
    setOpen,
    setWidth,
    setExpanded,
    openPage,
    selectTab,
    moveTab,
    closeTab,
  } = props.controls;
  const state = preparing ?? props.controls.state;
  const tabList = useRef<HTMLDivElement>(null);
  const tabDrag = useTabDrag({
    list: tabList,
    select: selectTab,
    move: moveTab,
  });
  const drag = useRef<{
    startX: number;
    startWidth: number;
    maxWidth: number;
  } | null>(null);
  const active = state.tabs.find((tab) => tab.id === state.activeTabId);
  const kinds = LAUNCHABLE_KINDS.filter(
    (kind) => !props.controls.hiddenKinds.includes(kind),
  );
  const panel = useRef<HTMLElement>(null);
  const resizeBounds = (): { width: number; maxWidth: number } => {
    // CSS can show less than the stored width to preserve room for the chat.
    // Both keyboard and pointer resizing start from what is on screen.
    const shown = panel.current?.getBoundingClientRect().width;
    const width = shown !== undefined && shown > 0 ? shown : state.width;
    const main = panel.current
      ?.closest(".ohb-shell")
      ?.querySelector(".ohb-shell-main");
    const mainMin = main
      ? Number.parseFloat(
          getComputedStyle(main).getPropertyValue("--main-min-width"),
        )
      : Number.NaN;
    return {
      width,
      maxWidth:
        main && Number.isFinite(mainMin)
          ? width + main.getBoundingClientRect().width - mainMin
          : Number.POSITIVE_INFINITY,
    };
  };
  const focusTab = (id: string): void => {
    requestAnimationFrame(() => {
      document.getElementById(`ohb-side-tab-${id}`)?.focus();
    });
  };
  const closeTabAndFocus = (id: string): void => {
    closeTab(id);
    // Focus follows the tab that takes its place, or the launcher.
    requestAnimationFrame(() => {
      panel.current
        ?.querySelector<HTMLElement>(`${SELECTED_TAB}, ${FIRST_TILE}`)
        ?.focus();
    });
  };
  const requestClose = (tab: SidePanelTab): void => {
    if (tab.kind === "terminal" && props.onCloseTerminal)
      props.onCloseTerminal(tab, closeTabAndFocus);
    else if (tab.kind === "sideChat" && props.onCloseSideChat)
      props.onCloseSideChat(tab, closeTabAndFocus);
    else closeTabAndFocus(tab.id);
  };
  const openNewTab = (): void => {
    openPage("newTab");
    requestAnimationFrame(() => {
      panel.current?.querySelector<HTMLElement>(FIRST_TILE)?.focus();
    });
  };
  const open = (kind: LaunchableKind): void => {
    if ((kind === "files" || kind === "terminal") && props.onRestore) {
      props.onRestore();
      return;
    }
    // A page picked in a New tab takes its place (D39).
    const replaceId = active?.kind === "newTab" ? active.id : undefined;
    // Terminals and side chats take focus themselves once they are there.
    if (kind === "terminal") props.onNewTerminal?.(replaceId);
    else if (kind === "sideChat") props.onNewSideChat?.(replaceId);
    else {
      openPage(kind, undefined, replaceId);
      // The tile is gone; focus the new tab unless its page took focus.
      requestAnimationFrame(() => {
        if (panel.current?.contains(document.activeElement)) return;
        panel.current?.querySelector<HTMLElement>(SELECTED_TAB)?.focus();
      });
    }
  };
  const closePanel = (): void => {
    setOpen(false);
    props.onClosed?.();
  };
  const focusOnOpen = props.focusOnOpen === true;
  useLayoutEffect(() => {
    const element = panel.current;
    // A page that already took focus (a detail heading) keeps it.
    if (
      !focusOnOpen ||
      preparing ||
      !element ||
      element.contains(document.activeElement)
    )
      return;
    element
      .querySelector<HTMLElement>(`${SELECTED_TAB}, ${FIRST_TILE}`)
      ?.focus({ preventScroll: true });
    // Not on `preparing`: a page that shows by itself leaves focus alone.
  }, [focusOnOpen]);
  useLayoutEffect(() => {
    // A new tab can land past the end of a full strip.
    const selected = tabList.current?.querySelector(".is-active");
    // jsdom has no scrollIntoView.
    if (typeof selected?.scrollIntoView === "function")
      selected.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [state.activeTabId]);
  const launcher = (
    <SidePanelLauncher
      kinds={kinds}
      creating={props.creating}
      unavailable={(kind) =>
        kind === "sideChat"
          ? props.sideChatUnavailable
          : kind === "terminal" || kind === "files"
            ? props.localUnavailable
            : undefined
      }
      onOpen={open}
    />
  );

  return (
    <aside
      ref={panel}
      className={`ohb-side-panel${preparing ? " is-preparing" : ""}`}
      inert={preparing !== undefined}
      aria-label={t("panel.title")}
      onKeyDown={(event) => {
        // Where the panel covers the chat, Escape is the way back (03 §5).
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (isNarrowViewport()) {
          event.preventDefault();
          closePanel();
        } else if (state.expanded) {
          event.preventDefault();
          setExpanded(false);
        }
      }}
      style={
        {
          "--side-panel-width": `${String(state.width)}px`,
          "--side-panel-min-width": `${String(SIDE_PANEL_MIN_WIDTH)}px`,
        } as CSSProperties
      }
    >
      <div
        className="ohb-side-panel-resize"
        role="separator"
        aria-label={t("panel.resize")}
        aria-orientation="vertical"
        aria-valuemin={SIDE_PANEL_MIN_WIDTH}
        aria-valuemax={SIDE_PANEL_MAX_WIDTH}
        aria-valuenow={state.width}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const { width, maxWidth } = resizeBounds();
          const step =
            event.key === "ArrowLeft" ? KEYBOARD_STEP : -KEYBOARD_STEP;
          setWidth(Math.min(maxWidth, width + step));
          event.preventDefault();
        }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          const { width, maxWidth } = resizeBounds();
          drag.current = {
            startX: event.clientX,
            startWidth: width,
            maxWidth,
          };
        }}
        onPointerMove={(event) => {
          if (!drag.current) return;
          const { startX, startWidth, maxWidth } = drag.current;
          setWidth(Math.min(maxWidth, startWidth + startX - event.clientX));
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
      />
      <header className="ohb-side-panel-header">
        <div
          ref={tabList}
          className="ohb-side-panel-tabs"
          role="tablist"
          aria-label={t("panel.pages")}
          onKeyDown={(event) => {
            const index = state.tabs.findIndex(
              (tab) => tab.id === state.activeTabId,
            );
            const current = state.tabs.at(index);
            if (index < 0 || !current) return;
            if (event.key === t("common.delete") || event.key === "Backspace") {
              event.preventDefault();
              requestClose(current);
              return;
            }
            const step =
              event.key === "ArrowRight"
                ? 1
                : event.key === "ArrowLeft"
                  ? -1
                  : 0;
            if (step === 0) return;
            event.preventDefault();
            const next = state.tabs.at(
              (index + step + state.tabs.length) % state.tabs.length,
            );
            if (next) {
              selectTab(next.id);
              focusTab(next.id);
            }
          }}
        >
          {state.tabs.map((tab) => {
            const { icon: Icon } = SIDE_PAGES[tab.kind];
            const label = sideTabLabel(tab, state.tabs);
            const closing = tab.kind === "terminal" && tab.state.closing;
            const selected = tab.id === state.activeTabId;
            const dragging = tab.id === tabDrag.draggingId;
            return (
              <div
                key={tab.id}
                role="presentation"
                data-side-tab={tab.id}
                className={`ohb-side-panel-tab${selected ? " is-active" : ""}${dragging ? " is-dragging" : ""}`}
                onPointerDown={(event) => {
                  tabDrag.onPointerDown(tab.id, event);
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={
                    selected ? `ohb-side-page-${tab.id}` : undefined
                  }
                  id={`ohb-side-tab-${tab.id}`}
                  tabIndex={selected ? 0 : -1}
                  title={label.detail ?? label.title}
                  onClick={() => {
                    selectTab(tab.id);
                  }}
                >
                  <Icon aria-hidden="true" size={14} />
                  <span>{label.title}</span>
                  {label.attention ? (
                    <span
                      className="ohb-side-panel-tab-attention"
                      role="img"
                      aria-label={label.attention}
                      title={label.attention}
                    />
                  ) : null}
                </button>
                {/* Mouse shortcut only; keyboard users close the selected tab with Delete. */}
                <button
                  type="button"
                  className="ohb-side-panel-tab-close"
                  aria-hidden="true"
                  tabIndex={-1}
                  title={t("panel.closeTab", { name: label.title })}
                  disabled={closing}
                  // A press on close never starts a drag of its tab.
                  onPointerDown={(event) => {
                    event.stopPropagation();
                  }}
                  onClick={() => {
                    requestClose(tab);
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
        </div>
        <IconButton label={t("panel.newTab")} onClick={openNewTab}>
          <Plus aria-hidden="true" size={15} />
        </IconButton>
        <span className="ohb-side-panel-actions">
          <IconButton
            className="ohb-side-panel-expand"
            label={state.expanded ? t("panel.restore") : t("panel.expand")}
            aria-pressed={state.expanded}
            onClick={() => {
              setExpanded(!state.expanded);
            }}
          >
            {state.expanded ? (
              <Minimize2 aria-hidden="true" size={14} />
            ) : (
              <Maximize2 aria-hidden="true" size={14} />
            )}
          </IconButton>
          <button
            type="button"
            className="ohb-side-panel-close"
            aria-label={t("panel.close")}
            title={t("panel.close")}
            onClick={closePanel}
          >
            {/* Below 1024px the panel covers the chat, so the way back is spelled out (03 §5). */}
            <span className="ohb-side-panel-close-text">
              {t("panel.backToChat")}
            </span>
            <PanelRight aria-hidden="true" size={15} />
          </button>
        </span>
      </header>
      {active ? (
        <div
          className="ohb-side-panel-page"
          role="tabpanel"
          id={`ohb-side-page-${active.id}`}
          aria-labelledby={`ohb-side-tab-${active.id}`}
        >
          {active.kind === "newTab" ? launcher : props.renderPage(active)}
        </div>
      ) : (
        launcher
      )}
    </aside>
  );
}
