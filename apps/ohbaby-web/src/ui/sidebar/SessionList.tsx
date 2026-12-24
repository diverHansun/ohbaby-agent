import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { normalizeSessionTitle } from "ohbaby-sdk";
import {
  remoteMoveTargets,
  type SidebarRemote,
  type SidebarSessionItem,
} from "../../store/sidebar-groups.js";
import type { getSessionPinsStore } from "./session-pins.js";
import {
  SessionMenu,
  type SessionExportFormat,
  type SessionMenuAnchor,
} from "./SessionMenu.js";
import { SessionRow } from "./SessionRow.js";
import { useSessionReorder } from "./use-session-reorder.js";

export interface SessionListProps {
  /** The group's visible rows, already ordered. */
  readonly sessions: readonly SidebarSessionItem[];
  readonly workspaces: readonly import("../../store/sidebar-groups.js").SidebarWorkspace[];
  readonly moving: ReadonlySet<string>;
  readonly onMoveSession: (
    session: SidebarSessionItem,
    directory: string | null,
  ) => void;
  readonly remoteGroups: readonly SidebarRemote[];
  /** Absent when this page cannot manage SSH; such chats then can't move. */
  readonly onChooseRemoteFolder?: (
    session: SidebarSessionItem,
    startDirectory?: string,
  ) => void;
  readonly pins: ReturnType<typeof getSessionPinsStore>;
  readonly activeSessionId: string | null;
  readonly disabled: boolean;
  /** Marks SSH chats with their device; workspace groups already name it. */
  readonly showDevice?: boolean;
  readonly onArchiveSession: (session: SidebarSessionItem) => Promise<boolean>;
  /** Opens the delete confirmation; `nextId` is the row below, if any. */
  readonly onDeleteSession: (
    session: SidebarSessionItem,
    nextId: string | undefined,
  ) => void;
  /** Called only with a normalized title that differs from the current one. */
  readonly onRenameSession: (
    session: SidebarSessionItem,
    title: string,
  ) => void;
  readonly onExportSession: (
    session: SidebarSessionItem,
    format: SessionExportFormat,
  ) => void;
  readonly onForkSession: (session: SidebarSessionItem) => void;
  readonly onSelectSession: (session: SidebarSessionItem) => void;
  /** Where focus goes when an archived row leaves no next row behind. */
  readonly fallbackFocus: () => HTMLElement | null;
  /** A pin change moves the row to another section; the sidebar refocuses it there. */
  readonly onPinChange: (sessionId: string) => void;
}

interface OpenSessionMenu {
  readonly sessionId: string;
  readonly anchor: SessionMenuAnchor;
  readonly trigger: HTMLButtonElement;
}

/**
 * The rows of one sidebar group with the row menu, pins, inline renaming
 * (one row at a time) and focus repair after archiving: focus moves to the
 * next row once the archived row leaves.
 */
export function SessionList(props: SessionListProps): ReactElement {
  const { sessions, pins } = props;
  const [menu, setMenu] = useState<OpenSessionMenu | null>(null);
  // A reorder keeps the edit open; the input gets its focus back.
  const [editingId, setEditingId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const archivedFocus = useRef<{
    trigger: HTMLButtonElement;
    next: HTMLButtonElement | null;
    succeeded: boolean;
  } | null>(null);
  const orderedIds = JSON.stringify(sessions.map((session) => session.id));
  const previousOrder = useRef(orderedIds);
  const restoreArchivedFocus = useCallback((): void => {
    const pending = archivedFocus.current;
    if (!pending?.succeeded || pending.trigger.isConnected || !mounted.current)
      return;
    archivedFocus.current = null;
    if (document.activeElement === document.body) {
      (pending.next?.isConnected ? pending.next : props.fallbackFocus())?.focus(
        { preventScroll: true },
      );
    }
  }, []);
  useLayoutEffect(() => {
    if (previousOrder.current !== orderedIds) setMenu(null);
    previousOrder.current = orderedIds;
    restoreArchivedFocus();
  }, [orderedIds, restoreArchivedFocus]);
  useEffect(() => {
    const cancelFocus = (event: Event): void => {
      const pending = archivedFocus.current;
      if (
        pending &&
        event.target instanceof Node &&
        !pending.trigger.closest(".ohb-session-row")?.contains(event.target)
      )
        archivedFocus.current = null;
    };
    document.addEventListener("focusin", cancelFocus);
    document.addEventListener("pointerdown", cancelFocus);
    return (): void => {
      document.removeEventListener("focusin", cancelFocus);
      document.removeEventListener("pointerdown", cancelFocus);
    };
  }, []);
  const { prepare, reordering } = useSessionReorder(listRef);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (props.disabled) setMenu(null);
    if (
      editingId &&
      (props.disabled || !sessions.some((row) => row.id === editingId))
    )
      setEditingId(null);
  }, [props.disabled, editingId, sessions]);
  const closeMenu = useCallback(
    (restoreFocus: boolean): void => {
      if (restoreFocus && menu?.trigger.isConnected)
        menu.trigger.focus({ preventScroll: true });
      setMenu(null);
    },
    [menu],
  );
  const menuSession = !props.disabled
    ? sessions.find((session) => session.id === menu?.sessionId)
    : undefined;
  const { onChooseRemoteFolder } = props;
  const setPin = (
    session: SidebarSessionItem,
    pinned: boolean,
    focus: HTMLElement | null,
  ): void => {
    prepare(focus);
    setMenu(null);
    props.onPinChange(session.id);
    pins.setPinned(session.id, pinned);
  };
  const endRename = (session: SidebarSessionItem, raw: string | null): void => {
    setEditingId(null);
    if (raw === null) return;
    const title = normalizeSessionTitle(raw);
    if (title === "" || title === session.title) return;
    props.onRenameSession(session, title);
  };
  const archive = (
    session: SidebarSessionItem,
    trigger: HTMLButtonElement | undefined,
  ): void => {
    const row = trigger?.closest(".ohb-session-row");
    const next =
      row?.nextElementSibling?.querySelector<HTMLButtonElement>(
        ".ohb-session-main",
      );
    if (menu) closeMenu(true);
    const pending = trigger
      ? { trigger, next: next ?? null, succeeded: false }
      : null;
    archivedFocus.current = pending;
    void props.onArchiveSession(session).then((success) => {
      if (!success) {
        if (archivedFocus.current === pending) archivedFocus.current = null;
        return;
      }
      pins.setPinned(session.id, false);
      if (pending) pending.succeeded = true;
      restoreArchivedFocus();
    });
  };

  return (
    <>
      <div ref={listRef} className="ohb-sidebar-list">
        {sessions.map((session) => (
          <SessionRow
            key={session.id}
            session={session}
            active={session.id === props.activeSessionId}
            disabled={props.disabled}
            pinned={session.pinned}
            showDevice={props.showDevice}
            moving={props.moving.has(session.id)}
            menuOpen={menuSession?.id === session.id}
            reordering={reordering}
            editing={!props.disabled && editingId === session.id}
            onSelect={() => {
              if (session.id !== props.activeSessionId)
                props.onSelectSession(session);
            }}
            onRenameStart={() => {
              setMenu(null);
              setEditingId(session.id);
            }}
            onRenameEnd={(title) => {
              endRename(session, title);
            }}
            onUnpin={(focus) => {
              setPin(session, false, focus);
            }}
            onMenu={(anchor, trigger) => {
              setMenu({ sessionId: session.id, anchor, trigger });
            }}
          />
        ))}
      </div>
      {menu && menuSession ? (
        <SessionMenu
          anchor={menu.anchor}
          pinned={menuSession.pinned}
          title={menuSession.title}
          busy={
            menuSession.activity === "running" ||
            menuSession.activity === "awaiting"
          }
          workspaces={
            menuSession.remote
              ? remoteMoveTargets(menuSession, props.remoteGroups)
              : props.workspaces
          }
          workspaceDirectory={
            menuSession.remote?.path ?? menuSession.workspaceDirectory
          }
          {...(menuSession.remote && onChooseRemoteFolder
            ? {
                onChooseFolder: (startDirectory?: string): void => {
                  closeMenu(true);
                  onChooseRemoteFolder(menuSession, startDirectory);
                },
              }
            : {})}
          {...(menuSession.remote && !onChooseRemoteFolder
            ? {}
            : {
                onMove: (directory: string | null): void => {
                  closeMenu(true);
                  props.onMoveSession(menuSession, directory);
                },
              })}
          onClose={closeMenu}
          onPin={() => {
            setPin(menuSession, !menuSession.pinned, menu.trigger);
          }}
          onRename={() => {
            // The input takes focus, so the menu does not hand it back.
            closeMenu(false);
            setEditingId(menuSession.id);
          }}
          onArchive={() => {
            archive(menuSession, menu.trigger);
          }}
          onDelete={() => {
            const next =
              menu.trigger.closest(".ohb-session-row")?.nextElementSibling;
            // The confirmation hands focus back to the row's menu button.
            closeMenu(true);
            props.onDeleteSession(
              menuSession,
              next instanceof HTMLElement ? next.dataset.sessionId : undefined,
            );
          }}
          onFork={() => {
            closeMenu(true);
            props.onForkSession(menuSession);
          }}
          onExport={(format) => {
            closeMenu(true);
            props.onExportSession(menuSession, format);
          }}
        />
      ) : null}
    </>
  );
}
