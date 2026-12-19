import type { UiWorkspaceSelection } from "ohbaby-sdk";

const WORKSPACE_KEY = "ohbaby:draft-workspace:new";
const ADDITIONAL_KEY = "ohbaby:draft-additional-workspaces:new";

export interface DraftSnapshot {
  /** Workspace chosen for the new-chat draft; null means No workspace. */
  readonly workspaceDirectory: string | null;
  /** The draft's other folders, after the primary one; empty without one. */
  readonly additionalWorkspaceDirectories: readonly string[];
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
  let snapshot: DraftSnapshot = {
    workspaceDirectory,
    additionalWorkspaceDirectories:
      workspaceDirectory === null ? [] : readAdditional(workspaceDirectory),
    locked: false,
  };
  const listeners = new Set<() => void>();
  const holds = new Set<symbol>();
  const syncLock = (): void => {
    replace({ ...snapshot, locked: holds.size > 0 });
  };
  const replace = (next: DraftSnapshot): void => {
    if (next.locked === snapshot.locked && sameSelection(next, snapshot))
      return;
    snapshot = next;
    write(next);
    for (const listener of listeners) listener();
  };
  const select = (selection: UiWorkspaceSelection): void => {
    replace({
      ...snapshot,
      ...normalizeSelection(selection),
    });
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

function write(snapshot: DraftSnapshot): void {
  try {
    const storage = globalThis.sessionStorage;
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
