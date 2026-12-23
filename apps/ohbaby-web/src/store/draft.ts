import type { UiSshTarget, UiWorkspaceSelection } from "ohbaby-sdk";
import type { StoreSnapshot } from "../api/daemon/wire.js";

/** Changing a draft's target would move it away from its pending receipt. */
export function hasUnknownDraft(snapshot: StoreSnapshot): boolean {
  return snapshot.unknownPromptRequests.some(
    (request) =>
      request.sessionId === undefined &&
      request.status === "unknown" &&
      !request.submitting,
  );
}

const WORKSPACE_KEY = "ohbaby:draft-workspace:new";
const ADDITIONAL_KEY = "ohbaby:draft-additional-workspaces:new";
const REMOTE_KEY = "ohbaby:draft-remote:new";

/** A folder on the draft's SSH device. */
export interface RemoteDraftFolder {
  readonly directory: string;
  /**
   * The host's confirmation of this folder and the operation that holds it.
   * They live in memory only: a reload or a long idle needs a new one.
   */
  readonly confirmed?: {
    readonly operationId: string;
    readonly selectionId: string;
  };
}

/** The SSH device and folders a new chat will use instead of local ones. */
export interface RemoteDraft {
  readonly draftId: string;
  readonly label: string;
  /** Opaque host identity: the same address must still be the same machine. */
  readonly deviceId: string;
  readonly target: UiSshTarget;
  /** Primary first; never empty. */
  readonly folders: readonly RemoteDraftFolder[];
  /** The device asks for a login before the message can go out. */
  readonly loginNeeded?: boolean;
}

const NO_FOLDERS: UiWorkspaceSelection = {
  workspaceDirectory: null,
  additionalWorkspaceDirectories: [],
};

export interface DraftSnapshot {
  /** Workspace chosen for the new-chat draft; null means No workspace. */
  readonly workspaceDirectory: string | null;
  /** The draft's other folders, after the primary one; empty without one. */
  readonly additionalWorkspaceDirectories: readonly string[];
  /** Set when the chat runs on an SSH device; the local folders are then empty. */
  readonly remote?: RemoteDraft;
  /**
   * The first prompt is creating the session: its folders are frozen until
   * the session is bound or the creation fails.
   */
  readonly locked: boolean;
}

export interface DraftStore {
  getSnapshot(): DraftSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Picks the primary folder. A different one starts the selection afresh;
   * the same one keeps the additional folders.
   */
  setWorkspace(directory: string | null): void;
  /** Starts a new selection with `directory` as its only folder. */
  resetWorkspace(directory: string | null): void;
  /** Replaces the whole selection (primary and additional together). */
  setSelection(selection: UiWorkspaceSelection): void;
  /** Switches to an SSH device; the local folders wait for `localSelection`. */
  setRemote(remote: RemoteDraft): void;
  /** The local folders, also while an SSH device is chosen. */
  localSelection(): UiWorkspaceSelection;
  /** Puts back an earlier snapshot's folders and device. */
  restore(previous: DraftSnapshot): void;
  /**
   * Freezes the folders while a first prompt creates its session. Returns the
   * release; the draft unlocks once every hold is released.
   */
  hold(): () => void;
  /** A new draft starts unlocked, whatever an earlier one still waits for. */
  releaseHolds(): void;
}

/**
 * The new-chat draft's folder selection. The text lives with the composer
 * draft under the fixed `new` scope; both use sessionStorage, so a reload
 * keeps them and another tab does not share them. The primary and the
 * additional folders always change together; a draft saved before the
 * additional list existed reads as having none.
 */
export function createDraftStore(): DraftStore {
  const workspaceDirectory = readWorkspace();
  let local: UiWorkspaceSelection = {
    workspaceDirectory,
    additionalWorkspaceDirectories:
      workspaceDirectory === null ? [] : readAdditional(workspaceDirectory),
  };
  const remote = readRemote();
  let snapshot: DraftSnapshot = {
    ...(remote ? { ...NO_FOLDERS, remote } : local),
    locked: false,
  };
  const listeners = new Set<() => void>();
  const holds = new Set<symbol>();
  const syncLock = (): void => {
    replace({ ...snapshot, locked: holds.size > 0 });
  };
  const replace = (next: DraftSnapshot): void => {
    if (
      next.locked === snapshot.locked &&
      next.remote === snapshot.remote &&
      sameSelection(next, snapshot)
    )
      return;
    snapshot = next;
    write(local, next.remote);
    for (const listener of listeners) listener();
  };
  const select = (selection: UiWorkspaceSelection): void => {
    local = normalizeSelection(selection);
    replace({ ...local, locked: snapshot.locked });
  };
  return {
    getSnapshot: (): DraftSnapshot => snapshot,
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setWorkspace: (directory): void => {
      if (directory === snapshot.workspaceDirectory) return;
      select({
        workspaceDirectory: directory,
        additionalWorkspaceDirectories: [],
      });
    },
    resetWorkspace: (directory): void => {
      select({
        workspaceDirectory: directory,
        additionalWorkspaceDirectories: [],
      });
    },
    setSelection: select,
    setRemote: (remote): void => {
      replace({ ...NO_FOLDERS, remote, locked: snapshot.locked });
    },
    localSelection: (): UiWorkspaceSelection => local,
    restore: (previous): void => {
      if (previous.remote)
        replace({
          ...NO_FOLDERS,
          remote: previous.remote,
          locked: snapshot.locked,
        });
      else select(previous);
    },
    hold: (): (() => void) => {
      const token = Symbol("hold");
      holds.add(token);
      syncLock();
      return () => {
        if (holds.delete(token)) syncLock();
      };
    },
    releaseHolds: (): void => {
      holds.clear();
      syncLock();
    },
  };
}

/** Drops duplicates and the primary from the additional list; none without a primary. */
export function normalizeSelection(
  selection: UiWorkspaceSelection,
): UiWorkspaceSelection {
  const primary = selection.workspaceDirectory;
  return {
    workspaceDirectory: primary,
    additionalWorkspaceDirectories:
      primary === null
        ? []
        : [...new Set(selection.additionalWorkspaceDirectories)].filter(
            (directory) => directory !== primary,
          ),
  };
}

export function sameSelection(
  a: UiWorkspaceSelection,
  b: UiWorkspaceSelection,
): boolean {
  return (
    a.workspaceDirectory === b.workspaceDirectory &&
    sameList(a.additionalWorkspaceDirectories, b.additionalWorkspaceDirectories)
  );
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function readWorkspace(): string | null {
  try {
    const value: unknown = JSON.parse(
      globalThis.sessionStorage.getItem(WORKSPACE_KEY) ?? "null",
    );
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function readAdditional(primary: string): readonly string[] {
  try {
    const value: unknown = JSON.parse(
      globalThis.sessionStorage.getItem(ADDITIONAL_KEY) ?? "[]",
    );
    return Array.isArray(value)
      ? normalizeSelection({
          workspaceDirectory: primary,
          additionalWorkspaceDirectories: value.filter(
            (item): item is string =>
              typeof item === "string" && item.length > 0,
          ),
        }).additionalWorkspaceDirectories
      : [];
  } catch {
    return [];
  }
}

function readRemote(): RemoteDraft | undefined {
  try {
    const value = JSON.parse(
      globalThis.sessionStorage.getItem(REMOTE_KEY) ?? "null",
    ) as {
      label?: unknown;
      deviceId?: unknown;
      target?: { host?: unknown; user?: unknown; port?: unknown };
      directories?: unknown;
    } | null;
    if (
      typeof value?.label !== "string" ||
      typeof value.deviceId !== "string" ||
      typeof value.target?.host !== "string" ||
      !Array.isArray(value.directories)
    )
      return undefined;
    const folders = value.directories.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (folders.length === 0) return undefined;
    const { host, user, port } = value.target;
    return {
      draftId: globalThis.crypto.randomUUID(),
      label: value.label,
      deviceId: value.deviceId,
      target: {
        host,
        ...(typeof user === "string" ? { user } : {}),
        ...(typeof port === "number" ? { port } : {}),
      },
      folders: folders.map((directory) => ({ directory })),
    };
  } catch {
    return undefined;
  }
}

function write(snapshot: UiWorkspaceSelection, remote?: RemoteDraft): void {
  try {
    const storage = globalThis.sessionStorage;
    // Only what the host can verify again: no operation, selection or login.
    if (remote)
      storage.setItem(
        REMOTE_KEY,
        JSON.stringify({
          label: remote.label,
          deviceId: remote.deviceId,
          target: remote.target,
          directories: remote.folders.map((folder) => folder.directory),
        }),
      );
    else storage.removeItem(REMOTE_KEY);
    if (snapshot.workspaceDirectory === null) storage.removeItem(WORKSPACE_KEY);
    else
      storage.setItem(
        WORKSPACE_KEY,
        JSON.stringify(snapshot.workspaceDirectory),
      );
    if (snapshot.additionalWorkspaceDirectories.length === 0)
      storage.removeItem(ADDITIONAL_KEY);
    else
      storage.setItem(
        ADDITIONAL_KEY,
        JSON.stringify(snapshot.additionalWorkspaceDirectories),
      );
  } catch {
    // The choice still applies for this page; it only resets on reload.
  }
}
