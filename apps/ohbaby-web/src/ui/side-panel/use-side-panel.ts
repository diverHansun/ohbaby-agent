import { useCallback, useEffect, useMemo, useState } from "react";
import type { DraftPanels } from "../../runtime/draft-panels.js";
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
  owner: string,
): SidePanelTab {
  return {
    id: globalThis.crypto.randomUUID(),
    kind,
    state,
    ...(kind === "terminal" || kind === "files" ? { owner } : {}),
  } as SidePanelTab;
}

/**
 * Opens the panel on `tab`. A page picked in New tab `replaceId` takes its
 * place; when the page already has a tab, the New tab only closes. A New tab
 * closed meanwhile changes nothing: the page is appended.
 */
function showTab<T extends SidePanelState>(
  current: T,
  tab: SidePanelTab,
  replaceId?: string,
): T {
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
  draft?: DraftPanels,
): SidePanelControls {
  const owner = rootSessionId ?? draft?.snapshot().key ?? "draft";
  const browser =
    typeof window === "undefined" ? undefined : window.ohbabyDesktop?.browser;
  const hiddenKey = (browser ? hiddenKinds : [...hiddenKinds, "browser"]).join(
    ",",
  );
  const [state, setState] = useState<
    SidePanelState & {
      owner: string;
      selected: ReadonlyMap<string, string>;
    }
  >(() => ({
    ...initialSidePanel(),
    expanded: false,
    tabs: [],
    owner,
    selected: new Map(),
  }));
  // Switch before painting. A request still resolving for another chat may
  // add its tab, but can never reveal it here or change this chat's selection.
  if (state.owner !== owner) {
    const selected = new Map(state.selected);
    if (state.activeTabId) selected.set(state.owner, state.activeTabId);
    else selected.delete(state.owner);
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    setState({
      ...state,
      owner,
      selected,
      activeTabId:
        selected.get(owner) ?? (!active?.owner ? active?.id : undefined),
    });
  }

  useEffect(
    () =>
      draft?.onTransfer((key, sessionId) => {
        setState((current) => {
          const selected = new Map(current.selected);
          const active =
            current.owner === key ? current.activeTabId : selected.get(key);
          selected.delete(key);
          if (sessionId && active) selected.set(sessionId, active);
          const adopted = new Set(
            current.tabs.flatMap((tab) =>
              tab.owner === key && tab.kind === "terminal"
                ? [tab.state.terminal.id]
                : [],
            ),
          );
          const tabs = current.tabs
            .filter((tab) => {
              if (tab.owner === key) return !!sessionId;
              // The accepted session may already have synchronized its own list.
              return !(
                tab.owner === sessionId &&
                tab.kind === "terminal" &&
                adopted.has(tab.state.terminal.id)
              );
            })
            .map((tab) => {
              if (tab.owner !== key) return tab;
              if (tab.kind === "terminal")
                return {
                  ...tab,
                  owner: sessionId,
                  state: {
                    ...tab.state,
                    terminal: {
                      ...tab.state.terminal,
                      draftId: undefined,
                      sessionId,
                    },
                  },
                };
              return { ...tab, owner: sessionId };
            });
          return {
            ...current,
            selected,
            tabs,
            activeTabId:
              current.owner === sessionId && active
                ? active
                : current.activeTabId,
          };
        });
      }),
    [draft],
  );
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
      const tab = createTab(kind, initial, owner);
      setState((current) => showTab(current, tab, replaceId));
    },
    [owner],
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
            : current.tabs.find(
                (tab) =>
                  tab.kind === kind && (!tab.owner || tab.owner === owner),
              );
        if (current.owner !== owner) return current;
        if (!target) return showTab(current, createTab(kind, pageState, owner));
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
    [owner],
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
              tab.kind === kind &&
              (!tab.owner || tab.owner === owner) &&
              same(tab.state as SidePageStates[K], state),
          );
        const added = states
          .filter((state) => !find(state))
          .map((state) => createTab(kind, state, owner));
        if (reveal && states.length > 0 && current.owner === owner) {
          const target = find(states[0]) ?? added[0];
          const others = added.filter((tab) => tab !== target);
          const tabs = [...current.tabs, ...others];
          return showTab({ ...current, tabs }, target, replaceId);
        }
        if (added.length === 0) return current;
        return {
          ...current,
          tabs: [...current.tabs, ...added],
          activeTabId:
            current.activeTabId ??
            (current.owner === owner ? added[0]?.id : undefined),
        };
      });
    },
    [owner],
  );
  const updateTabs = useCallback(
    <K extends SidePageKind>(
      kind: K,
      update: (state: SidePageStates[K]) => SidePageStates[K],
    ): void => {
      setState((current) => {
        const tabs = current.tabs.map((tab) => {
          if (tab.kind !== kind || (tab.owner && tab.owner !== owner))
            return tab;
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
    [owner],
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
        (!tab.owner || tab.owner === owner) &&
        (tab.kind !== "sideChat" || tab.state.mainSessionId === rootSessionId),
    );
    const activeTabId = tabs.some((tab) => tab.id === state.activeTabId)
      ? state.activeTabId
      : tabs.at(-1)?.id;
    return { ...state, tabs, activeTabId };
  }, [state, rootSessionId, hiddenKey, owner]);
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
