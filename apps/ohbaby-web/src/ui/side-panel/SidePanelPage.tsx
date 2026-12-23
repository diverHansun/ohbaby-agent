import { useI18n } from "../../i18n/index.js";
import type {
  ExternalOpenAppId,
  ExternalOpenCapabilities,
  UiBackendClient,
} from "ohbaby-sdk";
import type { TerminalApi } from "../../api/daemon/terminals.js";
import type { ReactElement } from "react";
import type { SubagentReadingCache } from "../session/SubagentConversationBody.js";
import type { SidePageTab, SidePanelTab } from "./side-pages.js";
import type { ViewerAction } from "./files/FileViewer.js";
import type { FilesStore } from "./files/files-store.js";
import { FilesView } from "./files/FilesView.js";
import { SubagentsPage } from "./subagents/SubagentsPage.js";
import { TerminalPage } from "./terminal/TerminalPage.js";
import type { SideChatConnection } from "../../runtime/side-chat.js";
import { SideChatPage } from "../side-chat/SideChatPage.js";
import type { SubagentInstances } from "../shared/subagent-instances.js";
import {
  BackgroundTaskOpener,
  type BackgroundTaskProbe,
} from "../shared/background-tasks.js";
import { BackgroundTasksPage } from "./background-tasks/BackgroundTasksPage.js";
import { BrowserPage } from "./browser/BrowserPage.js";
import type { SidePanelControls } from "./use-side-panel.js";

/** What the Files pages share; the shell keeps it (dual-workspace-files 06 §2.2). */
export interface FilesPageContext {
  /** Why this chat shows no files. */
  readonly unavailable?: string;
  /** The open chat's cache; absent until it is created for that chat. */
  readonly store?: FilesStore;
  readonly targets?: ExternalOpenCapabilities;
  readonly onMenuOpen?: () => void;
  readonly onOpenIn?: (
    ref: ViewerAction,
    target: ExternalOpenAppId,
    label: string,
  ) => void;
  readonly onCopy?: (text: string) => void;
  readonly onDownload: (ref: ViewerAction) => void;
}

/** What pages may need from the app; each page takes only its part. */
export interface SidePageContext {
  readonly client: UiBackendClient | null;
  /** The open primary session; absent for a new-chat draft. */
  readonly rootSessionId?: string;
  readonly subagentReadingCache: SubagentReadingCache;
  readonly subagentInstances: SubagentInstances;
  /** Whether and where the open chat has background tasks. */
  readonly backgroundTaskProbe: BackgroundTaskProbe;
  readonly setTabState: SidePanelControls["setTabState"];
  readonly files: FilesPageContext;
  readonly terminals: TerminalApi;
  readonly onTerminalExit: (
    tab: Extract<SidePanelTab, { kind: "terminal" }>,
    exitCode: number,
  ) => void;
  /** Re-reads the terminal list after a socket says its terminal is gone. */
  readonly onTerminalMissing: () => void;
  /** The side chat's own client; absent only until it is created. */
  readonly sideChat: (sideChatId: string) => SideChatConnection | undefined;
}

/** Renders one tab's page. A new page kind adds its case here. */
export function SidePanelPage(props: {
  readonly tab: SidePageTab;
  readonly context: SidePageContext;
}): ReactElement {
  const { t } = useI18n();
  const { tab, context } = props;
  switch (tab.kind) {
    case "browser": {
      const browser = window.ohbabyDesktop?.browser;
      return browser ? (
        <BrowserPage browser={browser} id={tab.id} page={tab.state.page} />
      ) : (
        <p className="ohb-side-notice">{t("panel.desktopOnly")}</p>
      );
    }
    case "subagents":
      return context.client && context.rootSessionId ? (
        <SubagentsPage
          key={context.rootSessionId}
          client={context.client}
          rootSessionId={context.rootSessionId}
          selectedSubagentId={tab.state.subagentId}
          anchor={tab.state.anchor}
          instances={context.subagentInstances}
          onSelect={(subagentId) => {
            context.setTabState(tab.id, "subagents", { subagentId });
          }}
          readingCache={context.subagentReadingCache}
        />
      ) : (
        <p className="ohb-side-notice">{t("panel.openForSubagents")}</p>
      );
    case "backgroundTasks":
      return context.client && context.rootSessionId ? (
        <BackgroundTasksPage
          key={context.rootSessionId}
          client={context.client}
          rootSessionId={context.rootSessionId}
          selectedJobId={tab.state.jobId}
          probe={context.backgroundTaskProbe}
          onSelect={(jobId) => {
            context.setTabState(
              tab.id,
              "backgroundTasks",
              jobId === undefined ? {} : { jobId },
            );
          }}
        />
      ) : (
        <p className="ohb-side-notice">{t("panel.openForTasks")}</p>
      );
    case "files": {
      if (context.files.unavailable)
        return <p className="ohb-side-notice">{context.files.unavailable}</p>;
      if (!context.client || !context.rootSessionId)
        return <p className="ohb-side-notice">{t("panel.openForFiles")}</p>;
      const { store } = context.files;
      // The store follows the chat one render later; show nothing meanwhile.
      if (store?.rootSessionId !== context.rootSessionId)
        return <div className="ohb-files-view" />;
      return (
        <FilesView
          key={store.rootSessionId}
          store={store}
          state={tab.state}
          onChange={(state) => {
            context.setTabState(tab.id, "files", state);
          }}
          targets={context.files.targets}
          onMenuOpen={context.files.onMenuOpen}
          onOpenIn={context.files.onOpenIn}
          onCopy={context.files.onCopy}
          onDownload={context.files.onDownload}
        />
      );
    }
    case "terminal":
      return (
        <TerminalPage
          api={context.terminals}
          state={tab.state}
          onExit={(exitCode) => {
            context.onTerminalExit(tab, exitCode);
          }}
          onMissing={context.onTerminalMissing}
        />
      );
    case "sideChat": {
      const connection = context.sideChat(tab.state.entry.sideChatId);
      return connection ? (
        <BackgroundTaskOpener.Provider value={undefined}>
          <SideChatPage connection={connection} entry={tab.state.entry} />
        </BackgroundTaskOpener.Provider>
      ) : (
        <p className="ohb-side-notice" role="status">
          {t("panel.connecting")}
        </p>
      );
    }
  }
}
