import { useCallback, useEffect, useMemo, useState } from "react";
import { useBrowserTabs } from "./browser/use-browser-tabs.js";
import {
  clampSidePanelWidth,
  initialSidePanel,
  rememberSidePanel,
} from "./side-panel-preference.js";
import {
  SIDE_PAGES,
  type SidePageKind,
  type SidePageStates,
  type SidePanelTab,
} from "./side-pages.js";

export interface SidePanelState {
  readonly open: boolean;
  readonly width: number;
  /** Covers the main area like a maximized pane; never remembered. */
  readonly expanded: boolean;
  readonly tabs: readonly SidePanelTab[];
  readonly activeTabId?: string;
}

export interface SidePanelControls {
  /**
   * What the panel shows: side chats of other main chats and tabs of hidden
   * kinds are left out.
   */
  readonly state: SidePanelState;
  /** Page kinds the open chat cannot show now; the launcher skips them. */
  readonly hiddenKinds: readonly SidePageKind[];
  readonly setOpen: (open: boolean) => void;
  readonly setWidth: (width: number) => void;
  readonly setExpanded: (expanded: boolean) => void;
  /**
   * Opens the page in a new tab; a kind may have several tabs (D36). `state`
   * lets an entry point open straight into a page, e.g. one subagent's detail.
   * `replaceId` names the New tab the page was picked in; the page takes its place.
   */
  readonly openPage: <K extends SidePageKind>(
    kind: K,
    state?: SidePageStates[K],
    replaceId?: string,
  ) => void;
  /**
   * Shows a page in the panel for an entry point elsewhere: reuses the
   * selected tab when it is that kind, else the first one of that kind, else
   * opens a new tab; then replaces its state.
   */
  readonly revealPage: <K extends SidePageKind>(
    kind: K,
    state: SidePageStates[K],
  ) => void;
  readonly selectTab: (id: string) => void;
  /**
   * Puts tab `id` where tab `targetId` is, shifting the tabs between them one
   * place (a drag in the tab strip). Only the order changes, so no page remounts.
   */
  readonly moveTab: (id: string, targetId: string) => void;
  readonly closeTab: (id: string) => void;
  /** Replaces one tab's page state; the kind guards against a mismatched shape. */
  readonly setTabState: <K extends SidePageKind>(
    id: string,
    kind: K,
    state: SidePageStates[K],
  ) => void;
  /**
   * Appends tabs found elsewhere (terminals after a reload) without opening the
   * panel or changing the selected tab; selects the first only when none is.
   * With `reveal`, opens the panel on the (existing or new) tab of the first
   * state instead, so a page that already arrived is never doubled. That tab
   * then takes the place of New tab `replaceId`, or just closes it when the page
   * already had a tab.
   */
  readonly addTabs: <K extends SidePageKind>(
    kind: K,
    states: readonly SidePageStates[K][],
    same: (left: SidePageStates[K], right: SidePageStates[K]) => boolean,
    reveal?: boolean,
    replaceId?: string,
  ) => void;
  /** Rewrites every tab of one kind, e.g. after a terminal list read. */
  readonly updateTabs: <K extends SidePageKind>(
    kind: K,
    update: (state: SidePageStates[K]) => SidePageStates[K],
  ) => void;
}

function createTab<K extends SidePageKind>(
  kind: K,
  state: SidePageStates[K],
): SidePanelTab {
  return { id: globalThis.crypto.randomUUID(), kind, state } as SidePanelTab;
}

/**
 * Opens the panel on `tab`. A page picked in New tab `replaceId` takes its
 * place; when the page already has a tab, the New tab only closes. A New tab
 * closed meanwhile changes nothing: the page is appended.
 */
function showTab(
  current: SidePanelState,
  tab: SidePanelTab,
  replaceId?: string,
): SidePanelState {
  const replacing = current.tabs.some(({ id }) => id === replaceId);
  const tabs = current.tabs.some(({ id }) => id === tab.id)
    ? current.tabs.filter(({ id }) => id !== replaceId)
    : replacing
      ? current.tabs.map((other) => (other.id === replaceId ? tab : other))
      : [...current.tabs, tab];
  return { ...current, open: true, tabs, activeTabId: tab.id };
}

/**
 * Right panel state lives only in the front end (D46). Tabs stay in memory, so
 * collapsing keeps them while a reload shows the launcher again (D50). A new
 * primary session resets session-scoped pages; tabs themselves stay open.
 */
export function useSidePanel(
  rootSessionId: string | undefined,
  /**
   * Kinds the open chat has nothing for (Background tasks before any task,
   * README D1). Their tabs hide without closing and come back later.
   */
  hiddenKinds: readonly SidePageKind[] = [],
): SidePanelControls {
  const browser =
    typeof window === "undefined" ? undefined : window.ohbabyDesktop?.browser;
  const hiddenKey = (browser ? hiddenKinds : [...hiddenKinds, "browser"]).join(
    ",",
  );
  const [state, setState] = useState<SidePanelState>(() => ({
    ...initialSidePanel(),
    expanded: false,
    tabs: [],
  }));
  useEffect(() => {
    rememberSidePanel({ open: state.open, width: state.width });
  }, [state.open, state.width]);
  useEffect(() => {
    setState((current) => ({
      ...current,
      tabs: current.tabs.map((tab) => {
        const { sessionScoped, initialState } = SIDE_PAGES[tab.kind];
        return sessionScoped && initialState !== undefined
          ? ({ ...tab, state: initialState } as SidePanelTab)
          : tab;
      }),
    }));
  }, [rootSessionId]);

  const setOpen = useCallback((open: boolean): void => {
    setState((current) => ({
      ...current,
      open,
      expanded: open && current.expanded,
    }));
  }, []);
  const setExpanded = useCallback((expanded: boolean): void => {
    setState((current) => ({ ...current, expanded }));
  }, []);
  const setWidth = useCallback((width: number): void => {
    setState((current) => ({ ...current, width: clampSidePanelWidth(width) }));
  }, []);
  const openPage = useCallback(
    <K extends SidePageKind>(
      kind: K,
      pageState?: SidePageStates[K],
      replaceId?: string,
    ): void => {
      const initial = pageState ?? SIDE_PAGES[kind].initialState;
      if (initial === undefined) return;
      const tab = createTab(kind, initial);
      setState((current) => showTab(current, tab, replaceId));
    },
    [],
  );
  const revealPage = useCallback(
    <K extends SidePageKind>(kind: K, pageState: SidePageStates[K]): void => {
      setState((current) => {
        const active = current.tabs.find(
          (tab) => tab.id === current.activeTabId,
        );
        const target =
          active?.kind === kind
            ? active
            : current.tabs.find((tab) => tab.kind === kind);
        if (!target) return showTab(current, createTab(kind, pageState));
        return {
          ...current,
          open: true,
          activeTabId: target.id,
          tabs: current.tabs.map((tab) =>
            tab.id === target.id
              ? ({ ...tab, state: pageState } as SidePanelTab)
              : tab,
          ),
        };
      });
    },
    [],
  );
  const selectTab = useCallback((id: string): void => {
    setState((current) => ({ ...current, activeTabId: id }));
  }, []);
  const moveTab = useCallback((id: string, targetId: string): void => {
    setState((current) => {
      // Indices in the full list, which also holds side chats of other chats.
      const from = current.tabs.findIndex((tab) => tab.id === id);
      const to = current.tabs.findIndex((tab) => tab.id === targetId);
      if (from < 0 || to < 0 || from === to) return current;
      const tabs = [...current.tabs];
      tabs.splice(to, 0, ...tabs.splice(from, 1));
      return { ...current, tabs };
    });
  }, []);
  const closeTab = useCallback((id: string): void => {
    setState((current) => {
      const index = current.tabs.findIndex((tab) => tab.id === id);
      if (index < 0) return current;
      const tabs = current.tabs.filter((tab) => tab.id !== id);
      const activeTabId =
        current.activeTabId === id
          ? tabs[Math.min(index, tabs.length - 1)]?.id
          : current.activeTabId;
      return { ...current, tabs, activeTabId };
    });
  }, []);
  const setTabState = useCallback(
    <K extends SidePageKind>(
      id: string,
      kind: K,
      pageState: SidePageStates[K],
    ): void => {
      setState((current) => ({
        ...current,
        tabs: current.tabs.map((tab) =>
          tab.id === id && tab.kind === kind
            ? ({ ...tab, state: pageState } as SidePanelTab)
            : tab,
        ),
      }));
    },
    [],
  );
  const addTabs = useCallback(
    <K extends SidePageKind>(
      kind: K,
      states: readonly SidePageStates[K][],
      same: (left: SidePageStates[K], right: SidePageStates[K]) => boolean,
      reveal = false,
      replaceId?: string,
    ): void => {
      setState((current) => {
        const find = (state: SidePageStates[K]): SidePanelTab | undefined =>
          current.tabs.find(
            (tab) =>
              tab.kind === kind && same(tab.state as SidePageStates[K], state),
          );
        const added = states
          .filter((state) => !find(state))
          .map((state) => createTab(kind, state));
        if (reveal && states.length > 0) {
          const target = find(states[0]) ?? added[0];
          const others = added.filter((tab) => tab !== target);
          const tabs = [...current.tabs, ...others];
          return showTab({ ...current, tabs }, target, replaceId);
        }
        if (added.length === 0) return current;
        return {
          ...current,
          tabs: [...current.tabs, ...added],
          activeTabId: current.activeTabId ?? added[0]?.id,
        };
      });
    },
    [],
  );
  const updateTabs = useCallback(
    <K extends SidePageKind>(
      kind: K,
      update: (state: SidePageStates[K]) => SidePageStates[K],
    ): void => {
      setState((current) => {
        const tabs = current.tabs.map((tab) => {
          if (tab.kind !== kind) return tab;
          const state = update(tab.state as SidePageStates[K]);
          return state === tab.state
            ? tab
            : ({ ...tab, state } as SidePanelTab);
        });
        // Unchanged tabs keep their identity, so nothing re-renders for nothing.
        return tabs.some((tab, index) => tab !== current.tabs[index])
          ? { ...current, tabs }
          : current;
      });
    },
    [],
  );
  useBrowserTabs(browser, state.tabs, setTabState);

  // A side chat tab shows only beside its main chat. The others stay open
  // (their clients too) and come back when that chat is opened again. Hidden
  // kinds work the same way.
  const visible = useMemo((): SidePanelState => {
    const hidden = new Set(hiddenKey === "" ? [] : hiddenKey.split(","));
    const tabs = state.tabs.filter(
      (tab) =>
        !hidden.has(tab.kind) &&
        (tab.kind !== "sideChat" || tab.state.mainSessionId === rootSessionId),
    );
    if (tabs.length === state.tabs.length) return state;
    const activeTabId = tabs.some((tab) => tab.id === state.activeTabId)
      ? state.activeTabId
      : tabs.at(-1)?.id;
    return { ...state, tabs, activeTabId };
  }, [state, rootSessionId, hiddenKey]);
  const hiddenList = useMemo(
    (): readonly SidePageKind[] =>
      hiddenKey === "" ? [] : (hiddenKey.split(",") as SidePageKind[]),
    [hiddenKey],
  );
  return {
    state: visible,
    hiddenKinds: hiddenList,
    setOpen,
    setWidth,
    setExpanded,
    openPage,
    revealPage,
    selectTab,
    moveTab,
    closeTab,
    setTabState,
    addTabs,
    updateTabs,
  };
}
