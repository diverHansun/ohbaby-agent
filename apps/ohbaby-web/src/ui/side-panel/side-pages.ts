import { type StaticKey, t } from "../../i18n/index.js";
import {
  AppWindow,
  Bot,
  FolderOpen,
  Globe,
  MessageCircleQuestion,
  SquareTerminal,
  Timer,
  type LucideIcon,
} from "lucide-react";
import type { TerminalInfo } from "ohbaby-sdk";
import type { BrowserState } from "../../ohbaby-desktop.js";
import type { SideChatEntry } from "../../runtime/side-chat.js";
import { baseName } from "./files/file-paths.js";
import type { FilesTabState } from "./files/files-tab.js";

/**
 * Each page kind's own tab state. A new page (file preview, terminal, built-in
 * browser, side chat) adds one entry here, one entry in `SIDE_PAGES` and one
 * case in `SidePanelPage`; the panel, tabs and launcher pick it up from there.
 */
export interface SidePageStates {
  /** The launcher in a tab; the page picked there takes this tab's place (D39). */
  readonly newTab: Readonly<Record<string, never>>;
  readonly subagents: {
    /** The instance whose detail is open; absent shows the list. */
    readonly subagentId?: string;
    /** Set only by an explicit "show this delegation" request. */
    readonly anchor?: SubagentAnchor;
  };
  readonly backgroundTasks: {
    /** The task whose detail is open; absent shows the list. */
    readonly jobId?: string;
  };
  readonly files: FilesTabState;
  readonly browser: { readonly page?: BrowserState };
  readonly terminal: {
    /** Always a real server terminal; tabs open only after it exists (D1). */
    readonly terminal: TerminalInfo;
    /** The server no longer lists it; an exit the page saw still wins (D9). */
    readonly gone?: boolean;
    /** This page is waiting for its close request (D7). */
    readonly closing?: boolean;
    /** The shell exited while shown; the tab keeps saying so after it is gone. */
    readonly exitCode?: number;
  };
  readonly sideChat: {
    /** The main chat it was opened from; its tab shows only beside that chat. */
    readonly mainSessionId: string;
    /** Always a real side chat; tabs open only after the server made one. */
    readonly entry: SideChatEntry;
    /** An approval is waiting in this side chat. */
    readonly awaitingApproval?: boolean;
  };
}

/** One delegation to scroll to; a new `token` repeats the request. */
export interface SubagentAnchor {
  readonly executionId: string;
  readonly token: number;
}

export type SidePageKind = keyof SidePageStates;

/** Kinds the launcher offers: every page but the launcher itself. */
export type LaunchableKind = Exclude<SidePageKind, "newTab">;

/** Pages whose tab opens only once the server made what it shows. */
export type ServerPageKind = Extract<SidePageKind, "terminal" | "sideChat">;

/** One open tab; `state` is typed by its page kind. */
export type SidePanelTab = {
  readonly [K in SidePageKind]: {
    readonly id: string;
    /** Files and terminals stay with their draft or primary session. */
    readonly owner?: string;
    readonly kind: K;
    readonly state: SidePageStates[K];
  };
}[SidePageKind];

/** A tab with a page of its own; the panel draws New tabs itself. */
export type SidePageTab = Exclude<SidePanelTab, { kind: "newTab" }>;

export interface SideTabLabel {
  readonly title: string;
  /** The tab's tooltip. */
  readonly detail?: string;
  /** A small dot after the title, explained by this text. */
  readonly attention?: string;
}

export interface SidePageDefinition<K extends SidePageKind> {
  readonly titleKey: StaticKey;
  /** One line for the launcher tile's tooltip. */
  readonly descriptionKey: StaticKey;
  readonly icon: LucideIcon;
  /**
   * The state a generic "open" starts from. Absent for terminals, whose tabs
   * open only with a real terminal from the server.
   */
  readonly initialState?: SidePageStates[K];
  /** A per-tab label; without it the tab uses `titleKey`. */
  readonly tabLabel?: (state: SidePageStates[K]) => SideTabLabel;
  /**
   * Pages about the open chat (Subagents) return to `initialState` when the
   * primary session changes; pages about the workspace or the web (terminal,
   * browser, file preview) keep theirs.
   */
  readonly sessionScoped: boolean;
}

/** Only pages that work today are listed (D36, D38); no placeholders. */
export const SIDE_PAGES: {
  readonly [K in SidePageKind]: SidePageDefinition<K>;
} = {
  newTab: {
    titleKey: "panel.newTab",
    descriptionKey: "panel.choose",
    icon: AppWindow,
    initialState: {},
    sessionScoped: false,
  },
  subagents: {
    titleKey: "panel.subagents",
    descriptionKey: "panel.manageSubagents",
    icon: Bot,
    initialState: {},
    sessionScoped: true,
  },
  backgroundTasks: {
    titleKey: "panel.background",
    descriptionKey: "panel.manageTasks",
    icon: Timer,
    initialState: {},
    sessionScoped: true,
  },
  files: {
    titleKey: "panel.files",
    descriptionKey: "panel.browseFiles",
    icon: FolderOpen,
    initialState: {},
    sessionScoped: false,
  },
  terminal: {
    titleKey: "panel.terminal",
    descriptionKey: "panel.run",
    icon: SquareTerminal,
    tabLabel: ({ terminal }) => ({
      title: terminal.remoteLabel
        ? `${terminal.remoteLabel} · ${terminal.title}`
        : terminal.title,
      // The shell is unknown until the terminal has started.
      detail: [terminal.remoteLabel, terminal.directory, terminal.shell]
        .filter(Boolean)
        .join(" · "),
    }),
    sessionScoped: false,
  },
  browser: {
    titleKey: "panel.browser",
    descriptionKey: "panel.openWebsite",
    icon: Globe,
    initialState: {},
    sessionScoped: false,
  },
  sideChat: {
    titleKey: "panel.sideChat",
    descriptionKey: "panel.ask",
    icon: MessageCircleQuestion,
    tabLabel: ({ entry, awaitingApproval }) => ({
      title: entry.title,
      ...(awaitingApproval ? { attention: t("panel.approval") } : {}),
    }),
    // Tabs belong to their main chat; `useSidePanel` hides the others.
    sessionScoped: false,
  },
};

/**
 * The label of one tab: its page's own, else the page title. Several Files
 * tabs would all say "Files", so then each names the file it previews.
 */
export function sideTabLabel(
  tab: SidePanelTab,
  tabs: readonly SidePanelTab[] = [],
): SideTabLabel {
  switch (tab.kind) {
    case "browser": {
      const { page } = tab.state;
      if (!page?.url) return { title: t("panel.browser") };
      return {
        title: page.title.trim() || page.url,
        detail: page.url,
      };
    }
    case "files": {
      const preview = tab.state.preview;
      const several = tabs.filter((other) => other.kind === "files").length > 1;
      return several && preview
        ? { title: baseName(preview.path), detail: preview.path }
        : { title: t("panel.files") };
    }
    case "terminal":
      return (
        SIDE_PAGES.terminal.tabLabel?.(tab.state) ?? {
          title: t("panel.terminal"),
        }
      );
    case "sideChat":
      return (
        SIDE_PAGES.sideChat.tabLabel?.(tab.state) ?? {
          title: t("panel.sideChat"),
        }
      );
    default:
      return { title: t(SIDE_PAGES[tab.kind].titleKey) };
  }
}

/** What the launcher lists, in this order. */
export const LAUNCHABLE_KINDS = (
  Object.keys(SIDE_PAGES) as SidePageKind[]
).filter((kind): kind is LaunchableKind => kind !== "newTab");
