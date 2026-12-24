import {
  globalSessionRequestDirectory,
  type UiGlobalSession,
  type UiSshGroup,
} from "ohbaby-sdk";
import type { WorkspaceScopeSummary } from "../api/daemon/wire.js";

/** Rows first shown per workspace group or Recents. */
export const GROUP_PAGE = 6;
/** Rows first shown in Pinned. */
export const PINNED_PAGE = 8;
/** Rows each Show more adds. */
export const SHOW_MORE_STEP = 20;

/** Lead column state, highest first: running, awaiting, then an unseen reply. */
export type SessionActivity = "idle" | "running" | "awaiting" | "unread";

/** A folder on an SSH device, as the sidebar names it. */
export type SidebarRemote = Pick<UiSshGroup, "label" | "path" | "groupId">;

export interface SidebarWorkspace {
  readonly directory: string;
  /** Set for a folder on an SSH device; `directory` is then a path there. */
  readonly remote?: SidebarRemote;
  /** False when the server lists the workspace but its folder is missing. */
  readonly available: boolean;
  /** A device folder the chat can't use yet: it is confirmed there first. */
  readonly unconfirmed?: true;
}

export interface SidebarSessionItem {
  readonly id: string;
  readonly title: string;
  readonly workspaceDirectory: string | null;
  /** The device folder of an SSH chat, whose `workspaceDirectory` is null. */
  readonly remote?: SidebarRemote;
  /** The device folders an SSH chat may use, its primary first. */
  readonly remoteDirectories?: readonly string[];
  /** Directory of the current turn: header, live stream and approvals use it. */
  readonly workingDirectory: string;
  /** Where reopening and the next turn go; a pending move wins. */
  readonly requestDirectory: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly activity: SessionActivity;
}

export type SidebarGroupKey = "pinned" | "recents" | `workspace:${string}`;

export interface SidebarGroup {
  readonly key: SidebarGroupKey;
  /** All loaded rows of the group. */
  readonly sessions: readonly SidebarSessionItem[];
  readonly visible: readonly SidebarSessionItem[];
  /** Loaded rows hidden behind Show more; never a server total. */
  readonly hiddenLoaded: number;
  /** Hidden rows exist, or more pages may hold rows for this group. */
  readonly canShowMore: boolean;
  readonly canShowLess: boolean;
}

export interface SidebarWorkspaceGroup extends SidebarGroup {
  readonly workspace: SidebarWorkspace;
}

export interface SidebarGroups {
  readonly pinned: SidebarGroup | null;
  readonly workspaces: readonly SidebarWorkspaceGroup[];
  readonly recents: SidebarGroup | null;
}

/** The device and primary folder of an SSH chat. */
export function sessionRemote(
  session: Pick<UiGlobalSession, "remoteWorkspace">,
): SidebarRemote | undefined {
  const remote = session.remoteWorkspace;
  const primary = remote?.directories.at(0);
  return remote && primary
    ? { label: remote.label, path: primary.path, groupId: primary.groupId }
    : undefined;
}

export function workspaceGroupKey(directory: string): SidebarGroupKey {
  return `workspace:${directory}`;
}

export function baseCount(key: SidebarGroupKey): number {
  return key === "pinned" ? PINNED_PAGE : GROUP_PAGE;
}

/**
 * Groups the loaded global list for the sidebar: Pinned, then workspaces in
 * server order, then Recents. Grouping follows `workspaceDirectory` only;
 * a workspace the scope list does not know gets a temporary group so no row
 * is lost. Folders on SSH devices follow the local ones, keyed by the host's
 * group id, so equal paths on two devices stay apart. A pinned row lives only in Pinned; every other row shows in its
 * workspace (if any) and in Recents, which keeps server order.
 */
export function selectSidebarGroups(input: {
  readonly workspaces: readonly WorkspaceScopeSummary[];
  readonly remoteGroups?: readonly SidebarRemote[];
  readonly sessions: readonly UiGlobalSession[];
  readonly pins: Readonly<Record<string, number>>;
  readonly activity: ReadonlyMap<string, SessionActivity>;
  /** Extra rows revealed by Show more, per group key. */
  readonly extra: Readonly<Partial<Record<SidebarGroupKey, number>>>;
  readonly hasMore: boolean;
}): SidebarGroups {
  const pinned: SidebarSessionItem[] = [];
  const byWorkspace = new Map<string, SidebarSessionItem[]>();
  const recents: SidebarSessionItem[] = [];
  const remotes = new Map(
    (input.remoteGroups ?? []).map((remote) => [remote.groupId, remote]),
  );
  const byRemote = new Map<string, SidebarSessionItem[]>();
  for (const session of input.sessions) {
    const item = toItem(session, input);
    if (item.pinned) {
      pinned.push(item);
      continue;
    }
    recents.push(item);
    if (item.remote) {
      const { groupId } = item.remote;
      remotes.set(groupId, remotes.get(groupId) ?? item.remote);
      const rows = byRemote.get(groupId) ?? [];
      rows.push(item);
      byRemote.set(groupId, rows);
    } else if (item.workspaceDirectory !== null) {
      const rows = byWorkspace.get(item.workspaceDirectory) ?? [];
      rows.push(item);
      byWorkspace.set(item.workspaceDirectory, rows);
    }
  }
  pinned.sort(
    (left, right) =>
      (input.pins[right.id] ?? 0) - (input.pins[left.id] ?? 0) ||
      left.id.localeCompare(right.id),
  );
  const group = (
    key: SidebarGroupKey,
    sessions: readonly SidebarSessionItem[],
  ): SidebarGroup => {
    const extra = input.extra[key] ?? 0;
    const visible = sessions.slice(0, baseCount(key) + extra);
    const hiddenLoaded = sessions.length - visible.length;
    return {
      key,
      sessions,
      visible,
      hiddenLoaded,
      canShowMore: hiddenLoaded > 0 || input.hasMore,
      canShowLess: extra > 0,
    };
  };
  const known = new Set(
    input.workspaces.map((workspace) => workspace.directory),
  );
  const workspaces: SidebarWorkspaceGroup[] = input.workspaces.map((scope) => ({
    ...group(
      workspaceGroupKey(scope.directory),
      byWorkspace.get(scope.directory) ?? [],
    ),
    workspace: { directory: scope.directory, available: scope.available },
  }));
  for (const [directory, rows] of byWorkspace) {
    if (known.has(directory)) continue;
    workspaces.push({
      ...group(workspaceGroupKey(directory), rows),
      workspace: { directory, available: true },
    });
  }
  for (const [groupId, remote] of remotes)
    workspaces.push({
      ...group(workspaceGroupKey(groupId), byRemote.get(groupId) ?? []),
      workspace: { directory: remote.path, remote, available: true },
    });
  const anyPins = Object.keys(input.pins).length > 0;
  return {
    pinned:
      pinned.length > 0 || (anyPins && input.hasMore)
        ? group("pinned", pinned)
        : null,
    workspaces,
    recents:
      recents.length > 0 || input.hasMore ? group("recents", recents) : null,
  };
}

function toItem(
  session: UiGlobalSession,
  input: {
    readonly pins: Readonly<Record<string, number>>;
    readonly activity: ReadonlyMap<string, SessionActivity>;
  },
): SidebarSessionItem {
  const remote = sessionRemote(session);
  return {
    ...(remote
      ? {
          remote,
          remoteDirectories: session.remoteWorkspace?.directories.map(
            ({ path }) => path,
          ),
        }
      : {}),
    id: session.id,
    title: session.title,
    workspaceDirectory: session.workspaceDirectory,
    workingDirectory: session.workingDirectory,
    requestDirectory: globalSessionRequestDirectory(session),
    updatedAt: session.updatedAt,
    pinned: Object.hasOwn(input.pins, session.id),
    activity: input.activity.get(session.id) ?? "idle",
  };
}

/** Where an SSH chat can move: its own folders, then others on its device. */
export function remoteMoveTargets(
  session: SidebarSessionItem,
  groups: readonly SidebarRemote[],
): readonly SidebarWorkspace[] {
  const own = session.remoteDirectories ?? [];
  const others = new Set(
    groups
      .filter(({ label }) => label === session.remote?.label)
      .map(({ path }) => path),
  );
  for (const directory of own) others.delete(directory);
  return [
    ...own.map((directory) => ({ directory, available: true })),
    ...[...others].map((directory) => ({
      directory,
      available: true,
      unconfirmed: true as const,
    })),
  ];
}

function workspaceKeyOf(session: UiGlobalSession): SidebarGroupKey {
  const directory =
    sessionRemote(session)?.groupId ?? session.workspaceDirectory;
  return directory === null ? "recents" : workspaceGroupKey(directory);
}

/** How many loaded sessions fall into `key`; Show more pages until this is enough. */
export function countGroupRows(
  key: SidebarGroupKey,
  sessions: readonly UiGlobalSession[],
  pins: Readonly<Record<string, number>>,
): number {
  let count = 0;
  for (const session of sessions) {
    const pinned = Object.hasOwn(pins, session.id);
    if (key === "recents") {
      if (!pinned) count += 1;
      continue;
    }
    const rowKey: SidebarGroupKey = pinned ? "pinned" : workspaceKeyOf(session);
    if (rowKey === key) count += 1;
  }
  return count;
}
