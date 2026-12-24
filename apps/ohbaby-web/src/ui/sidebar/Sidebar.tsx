import { useI18n } from "../../i18n/index.js";
import {
  globalSessionRequestDirectory,
  type UiGlobalSession,
} from "ohbaby-sdk";
import {
  AlertCircle,
  ChevronRight,
  FolderPlus,
  PanelLeft,
  SquarePen,
  Search,
  Settings,
} from "lucide-react";
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { GlobalCatalogSnapshot } from "../../store/global-catalog.js";
import {
  baseCount,
  countGroupRows,
  sessionRemote,
  selectSidebarGroups,
  SHOW_MORE_STEP,
  type SessionActivity,
  type SidebarGroup,
  type SidebarGroupKey,
  type SidebarRemote,
  type SidebarSessionItem,
} from "../../store/sidebar-groups.js";
import { SearchDialog } from "../search/SearchDialog.js";
import type { SessionSearch } from "../search/useSessionSearch.js";
import { DeleteSessionDialog } from "../shared/DeleteSessionDialog.js";
import { IconButton } from "../shared/IconButton.js";
import { useDelayed } from "../shared/use-delayed.js";
import { Wordmark } from "../shared/Wordmark.js";
import {
  readCollapsedGroups,
  writeCollapsedGroups,
} from "./collapsed-groups.js";
import { GroupFooter } from "./GroupFooter.js";
import { SidebarCollapse } from "./SidebarCollapse.js";
import { WorkspaceGroup } from "./WorkspaceGroup.js";
import { getGlobalSessionPinsStore } from "./session-pins.js";
import { getSessionSeenStore, isUnread } from "./session-seen.js";
import type { SessionExportFormat } from "./SessionMenu.js";
import { SessionList } from "./SessionList.js";
import { SidebarUpdate } from "./SidebarUpdate.js";

/** Lists that answer within this time show no loading line (04 §3). */
const LOADING_DELAY_MS = 300;

export interface SidebarProps {
  readonly serverUrl?: string;
  readonly searchOpen: boolean;
  readonly onSearchOpenChange: (open: boolean) => void;
  readonly searchSessions: SessionSearch;
  readonly catalog: GlobalCatalogSnapshot;
  readonly activeSessionId: string | null;
  /** Running and awaiting state; known only for the connected instance (06 §3.4). */
  readonly activity: ReadonlyMap<string, SessionActivity>;
  /** Epoch ms the open chat's latest reply ended, from its own runs. */
  readonly activeTurnEndedAt?: number;
  readonly disabled: boolean;
  readonly onCollapse: () => void;
  /** `null` starts a draft in No workspace. */
  readonly onNewChat: (workspaceDirectory: string | null) => void;
  /** New chat on an SSH device; absent when this page cannot manage SSH. */
  readonly onNewRemoteChat?: (remote: SidebarRemote) => void;
  readonly onSelectSession: (
    session: SidebarSessionItem,
    search?: { messageId?: string },
  ) => void;
  readonly onArchiveSession: (session: SidebarSessionItem) => Promise<boolean>;
  /** Deletes a listed chat for good, once confirmed here. */
  readonly deletion: Pick<
    OhbabyWebRuntime,
    "deleteActiveSession" | "archiveImpact"
  >;
  /** `title` is already normalized and differs from the current one. */
  readonly onRenameSession: (
    session: SidebarSessionItem,
    title: string,
  ) => void;
  readonly onForkSession: (session: SidebarSessionItem) => void;
  readonly onExportSession: (
    session: SidebarSessionItem,
    format: SessionExportFormat,
  ) => void;
  readonly onMoveSession: (
    session: SidebarSessionItem,
    directory: string | null,
  ) => Promise<boolean>;
  /** Moves an SSH chat to a folder still to be confirmed on its device. */
  readonly onChooseRemoteFolder?: (
    session: SidebarSessionItem,
    startDirectory?: string,
  ) => void;
  readonly onHideWorkspace: (directory: string) => void;
  readonly onOpenFolder: () => void;
  readonly onRetry: () => void;
  readonly onOpenSettings: (trigger: HTMLElement) => void;
  readonly onLoadMore: (
    enough: (sessions: readonly UiGlobalSession[]) => boolean,
  ) => Promise<void>;
}

/** Folds every workspace at once; each workspace keeps its own key. */
const WORKSPACES_KEY = "workspaces";

function focusRowPart(id: string | undefined, selector: string): void {
  Array.from(document.querySelectorAll<HTMLElement>("[data-session-id]"))
    .find((element) => element.dataset.sessionId === id)
    ?.querySelector<HTMLElement>(selector)
    ?.focus({ preventScroll: true });
}

/**
 * Wordmark, New chat and every chat across workspaces (03 §4.4): Pinned, then
 * workspaces, then Recents; Settings sits at the bottom. Each group shows 6 rows (Pinned 8) and Show more
 * adds 20, paging the global list when the loaded rows are not enough.
 */
export function Sidebar(props: SidebarProps): ReactElement {
  const { t } = useI18n();
  const newRef = useRef<HTMLButtonElement>(null);
  const movedFocus = useRef<string | null>(null);
  // The dialog hands focus back to where it was opened from on close.
  const closeSearch = (): void => {
    props.onSearchOpenChange(false);
  };
  const pinsStore = useMemo(
    () => getGlobalSessionPinsStore(props.serverUrl),
    [props.serverUrl],
  );
  const pins = useSyncExternalStore(
    useCallback(
      (listener: () => void) => pinsStore.subscribe(listener),
      [pinsStore],
    ),
    () => pinsStore.getSnapshot(),
  );
  const seenStore = useMemo(
    () => getSessionSeenStore(props.serverUrl),
    [props.serverUrl],
  );
  const seen = useSyncExternalStore(
    useCallback(
      (listener: () => void) => seenStore.subscribe(listener),
      [seenStore],
    ),
    () => seenStore.getSnapshot(),
  );
  const { catalog } = props;
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible);
  // The open chat's replies are seen as they arrive, but only on a visible
  // page: a background tab must not clear the dot in the others (02 F4).
  const listedTurnEnd = catalog.sessions.find(
    (session) => session.id === props.activeSessionId,
  )?.lastTurnEndedAt;
  const { activeSessionId, activeTurnEndedAt } = props;
  useEffect(() => {
    if (!activeSessionId || !visible) return;
    const listed =
      listedTurnEnd === undefined ? Number.NaN : Date.parse(listedTurnEnd);
    const at = Math.max(
      Number.isFinite(listed) ? listed : 0,
      activeTurnEndedAt ?? 0,
    );
    if (at > 0) seenStore.markSeen(activeSessionId, at);
  }, [seenStore, activeSessionId, visible, listedTurnEnd, activeTurnEndedAt]);
  // The open chat's live state wins. Other chats' running state comes from the
  // list, and wins over an unseen reply.
  const activity = useMemo((): ReadonlyMap<string, SessionActivity> => {
    const merged = new Map(props.activity);
    for (const session of catalog.sessions) {
      if (merged.has(session.id) || session.id === props.activeSessionId)
        continue;
      if (session.running) merged.set(session.id, "running");
      else if (isUnread(session, seen, props.activeSessionId))
        merged.set(session.id, "unread");
    }
    return merged;
  }, [props.activity, catalog.sessions, seen, props.activeSessionId]);
  const [collapsed, setCollapsed] = useState(readCollapsedGroups);
  const [extra, setExtra] = useState<
    Readonly<Partial<Record<SidebarGroupKey, number>>>
  >({});
  const [loadingKey, setLoadingKey] = useState<SidebarGroupKey | null>(null);
  const [moving, setMoving] = useState<ReadonlySet<string>>(new Set());
  useLayoutEffect(() => {
    if (movedFocus.current === null) return;
    const id = movedFocus.current;
    movedFocus.current = null;
    if (document.activeElement === document.body) {
      focusRowPart(id, ".ohb-session-actions");
      if (document.activeElement === document.body)
        newRef.current?.focus({ preventScroll: true });
    }
  }, [moving, catalog.sessions, pins.pins]);
  const [deleting, setDeleting] = useState<{
    readonly session: SidebarSessionItem;
    readonly nextId: string | undefined;
  } | null>(null);
  // The dialog returns focus to the row it came from. When that row is gone,
  // focus goes to the next one, else to New chat.
  const deletingNext = useRef<{ readonly id: string | undefined } | null>(null);
  useLayoutEffect(() => {
    if (deleting) {
      deletingNext.current = { id: deleting.nextId };
      return;
    }
    const next = deletingNext.current;
    deletingNext.current = null;
    if (!next || document.activeElement !== document.body) return;
    focusRowPart(next.id, ".ohb-session-main");
    if (document.activeElement === document.body)
      newRef.current?.focus({ preventScroll: true });
  }, [deleting]);
  const groups = useMemo(
    () =>
      selectSidebarGroups({
        workspaces: catalog.workspaces,
        remoteGroups: catalog.remoteGroups,
        sessions: catalog.sessions,
        pins: pins.pins,
        activity,
        extra,
        hasMore: catalog.nextCursor !== undefined,
      }),
    [
      catalog.workspaces,
      catalog.remoteGroups,
      catalog.sessions,
      catalog.nextCursor,
      pins.pins,
      activity,
      extra,
    ],
  );
  const showLoading = useDelayed(
    catalog.sessions.length === 0 && catalog.sessionsStatus === "loading",
    LOADING_DELAY_MS,
  );
  const activeRow = catalog.sessions.find(
    (session) => session.id === props.activeSessionId,
  );
  const activeWorkspace = activeRow?.workspaceDirectory ?? null;
  const activeRemote = activeRow && sessionRemote(activeRow)?.groupId;

  const toggle = useCallback((key: string): void => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeCollapsedGroups(next);
      return next;
    });
  }, []);
  const showMore = (key: SidebarGroupKey): void => {
    const added = (extra[key] ?? 0) + SHOW_MORE_STEP;
    setExtra((current) => ({ ...current, [key]: added }));
    const target = baseCount(key) + added;
    const pinned = pins.pins;
    if (
      catalog.nextCursor === undefined ||
      countGroupRows(key, catalog.sessions, pinned) >= target
    )
      return;
    setLoadingKey(key);
    void props
      .onLoadMore((rows) => countGroupRows(key, rows, pinned) >= target)
      .finally(() => {
        setLoadingKey((current) => (current === key ? null : current));
      });
  };
  const showLess = (key: SidebarGroupKey): void => {
    setExtra((current) => ({ ...current, [key]: 0 }));
  };
  const list = (group: SidebarGroup): ReactNode => (
    <>
      {group.sessions.length === 0 && !group.canShowMore ? (
        // Like Codex: an empty workspace still says so instead of collapsing to a bare heading.
        <p className="ohb-sidebar-empty">{t("sidebar.empty")}</p>
      ) : null}
      <SessionList
        sessions={group.visible}
        pins={pinsStore}
        workspaces={catalog.workspaces}
        remoteGroups={catalog.remoteGroups}
        onChooseRemoteFolder={props.onChooseRemoteFolder}
        showDevice={group.key === "pinned" || group.key === "recents"}
        moving={moving}
        onMoveSession={(session, directory) => {
          setMoving((current) => new Set(current).add(session.id));
          void props
            .onMoveSession(session, directory)
            .then(() => {
              movedFocus.current = session.id;
            })
            .finally(() => {
              setMoving((current) => {
                const next = new Set(current);
                next.delete(session.id);
                return next;
              });
            });
        }}
        activeSessionId={props.activeSessionId}
        disabled={props.disabled}
        fallbackFocus={() => newRef.current}
        onPinChange={(id) => {
          movedFocus.current = id;
        }}
        onSelectSession={props.onSelectSession}
        onArchiveSession={props.onArchiveSession}
        onDeleteSession={(session, nextId) => {
          setDeleting({ session, nextId });
        }}
        onRenameSession={props.onRenameSession}
        onExportSession={props.onExportSession}
        onForkSession={props.onForkSession}
      />
      <GroupFooter
        group={group}
        loading={loadingKey === group.key}
        onMore={() => {
          showMore(group.key);
        }}
        onLess={() => {
          showLess(group.key);
        }}
      />
    </>
  );

  return (
    <aside className="ohb-sidebar" aria-label={t("sidebar.chats")}>
      <div className="ohb-sidebar-top">
        <Wordmark size="sm" />
        <IconButton label={t("sidebar.collapse")} onClick={props.onCollapse}>
          <PanelLeft aria-hidden="true" size={15} />
        </IconButton>
      </div>
      <nav className="ohb-sidebar-nav">
        <button
          ref={newRef}
          type="button"
          className="ohb-sidebar-nav-item ohb-sidebar-new"
          onClick={() => {
            props.onNewChat(null);
          }}
        >
          <SquarePen aria-hidden="true" size={15} />
          <span>{t("sidebar.newChat")}</span>
        </button>
        <button
          type="button"
          className="ohb-sidebar-nav-item"
          aria-haspopup="dialog"
          aria-label={t("sidebar.search")}
          aria-keyshortcuts="Meta+K Control+K"
          onClick={() => {
            props.onSearchOpenChange(true);
          }}
        >
          <Search aria-hidden="true" size={15} />
          <span>{t("common.search")}</span>
        </button>
      </nav>
      <div className="ohb-sidebar-scroll">
        {pins.error ? (
          <p className="ohb-session-pin-error" role="status">
            {t("sidebar.pinsError")}
          </p>
        ) : null}
        {groups.pinned ? (
          <SidebarSection
            title={t("sidebar.pinned")}
            className="ohb-sidebar-pinned"
            expanded={!collapsed.has("pinned")}
            onToggle={() => {
              toggle("pinned");
            }}
          >
            {list(groups.pinned)}
          </SidebarSection>
        ) : null}
        <SidebarSection
          title={t("sidebar.workspaces")}
          expanded={!collapsed.has(WORKSPACES_KEY)}
          onToggle={() => {
            toggle(WORKSPACES_KEY);
          }}
          actions={
            <>
              {catalog.workspacesStatus === "error" ? (
                <IconButton
                  label={t("sidebar.workspaceError")}
                  onClick={props.onRetry}
                >
                  <AlertCircle aria-hidden="true" size={13} />
                </IconButton>
              ) : null}
              <IconButton
                label={t("sidebar.folder")}
                className="ohb-sidebar-open-folder"
                onClick={props.onOpenFolder}
              >
                <FolderPlus aria-hidden="true" size={13} />
              </IconButton>
            </>
          }
        >
          {groups.workspaces.map((group) => {
            const { directory, available, remote } = group.workspace;
            const { onNewRemoteChat } = props;
            const newChat = remote
              ? onNewRemoteChat &&
                ((): void => {
                  onNewRemoteChat(remote);
                })
              : available
                ? (): void => {
                    props.onNewChat(directory);
                  }
                : undefined;
            return (
              <WorkspaceGroup
                key={group.key}
                directory={directory}
                {...(remote ? { device: remote.label } : {})}
                current={
                  remote
                    ? remote.groupId === activeRemote
                    : directory === activeWorkspace
                }
                available={available}
                expanded={!collapsed.has(group.key)}
                onToggle={() => {
                  toggle(group.key);
                }}
                {...(newChat ? { onNewChat: newChat } : {})}
                {...(remote
                  ? {}
                  : {
                      onHide: (): void => {
                        props.onHideWorkspace(directory);
                      },
                    })}
              >
                {list(group)}
              </WorkspaceGroup>
            );
          })}
        </SidebarSection>
        {groups.recents ? (
          <SidebarSection
            title={t("sidebar.recents")}
            className="ohb-sidebar-recents"
            expanded={!collapsed.has("recents")}
            onToggle={() => {
              toggle("recents");
            }}
          >
            {list(groups.recents)}
          </SidebarSection>
        ) : null}
        {showLoading ? (
          <p className="ohb-sidebar-status">{t("common.loading")}</p>
        ) : null}
        {catalog.sessionsStatus === "error" && catalog.sessions.length === 0 ? (
          <p className="ohb-sidebar-status" role="alert">
            <span>{t("sidebar.chatsError")}</span>
            <button type="button" onClick={props.onRetry}>
              {t("common.retry")}
            </button>
          </p>
        ) : null}
      </div>
      {props.searchOpen ? (
        <SearchDialog
          search={props.searchSessions}
          recent={catalog.sessions}
          activeSessionId={props.activeSessionId}
          onClose={closeSearch}
          onSelect={({ session, messageId }) => {
            closeSearch();
            props.onSelectSession(
              {
                ...session,
                requestDirectory: globalSessionRequestDirectory(session),
                pinned: session.id in pins.pins,
                activity: activity.get(session.id) ?? "idle",
              },
              { messageId },
            );
          }}
        />
      ) : null}
      {deleting ? (
        <DeleteSessionDialog
          sessionId={deleting.session.id}
          title={deleting.session.title.trim() || t("sidebar.untitled")}
          impact={props.deletion}
          onDelete={async () => {
            const { id } = deleting.session;
            await props.deletion.deleteActiveSession(id);
            pinsStore.setPinned(id, false);
            setDeleting(null);
          }}
          onCancel={() => {
            setDeleting(null);
          }}
        />
      ) : null}
      <div className="ohb-sidebar-footer">
        <SidebarUpdate />
        <button
          type="button"
          className="ohb-sidebar-nav-item ohb-sidebar-settings"
          aria-haspopup="dialog"
          onClick={(event) => {
            props.onOpenSettings(event.currentTarget);
          }}
        >
          <Settings aria-hidden="true" size={15} />
          <span>{t("sidebar.settings")}</span>
        </button>
      </div>
    </aside>
  );
}

/**
 * A foldable section: Pinned, Workspaces and Recents share this heading so
 * their size, colour and left edge match. The chevron follows the title.
 */
function SidebarSection(props: {
  readonly title: string;
  readonly className?: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** Buttons at the right end of the heading, outside the toggle. */
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}): ReactElement {
  return (
    <section
      className={`ohb-sidebar-section${props.className ? ` ${props.className}` : ""}`}
      aria-label={props.title}
    >
      <div className="ohb-sidebar-section-title">
        <button
          type="button"
          className="ohb-sidebar-section-toggle"
          aria-expanded={props.expanded}
          onClick={props.onToggle}
        >
          <span>{props.title}</span>
          <ChevronRight
            aria-hidden="true"
            size={12}
            className={`ohb-workspace-chevron${props.expanded ? " is-open" : ""}`}
          />
        </button>
        {props.actions ? (
          <span className="ohb-sidebar-section-actions">{props.actions}</span>
        ) : null}
      </div>
      <SidebarCollapse open={props.expanded} variant="section">
        {props.children}
      </SidebarCollapse>
    </section>
  );
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener("visibilitychange", listener);
  return () => {
    document.removeEventListener("visibilitychange", listener);
  };
}

function pageVisible(): boolean {
  return document.visibilityState === "visible";
}
