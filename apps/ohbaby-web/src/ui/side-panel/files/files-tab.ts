import type { FileRef, FileRoot, WatchTarget } from "ohbaby-sdk";
import { FILE_WATCH_MAX_TARGETS } from "ohbaby-sdk";
import type { PreviewRoot } from "../../../api/daemon/session-files.js";
import {
  ancestorDirs,
  parentDir,
  refKey,
  selectedFolders,
} from "./file-paths.js";

/**
 * A tree's root: the session area, or one selected workspace folder named by
 * its actual directory (absent only before the scope is known).
 */
export interface FilesPlace {
  readonly root: FileRoot;
  readonly workspace?: string;
}

export interface OpenFileRef {
  readonly root: PreviewRoot;
  readonly path: string;
  /** The selected folder of a `workspace` file. */
  readonly workspace?: string;
  readonly line?: number;
}

/**
 * One Files tab (06 §2.1). It lives in the side panel's tab list, so it
 * survives tab switches and a collapsed panel; the files themselves are in
 * the `FilesStore`.
 */
export interface FilesTabState {
  /** Absent picks the project when the chat has one. */
  readonly root?: FileRoot;
  /** The folder shown when `root` is workspace; absent is the primary one. */
  readonly workspace?: string;
  /** The one file this tab previews. */
  readonly preview?: {
    readonly root: PreviewRoot;
    readonly path: string;
    readonly workspace?: string;
    readonly line?: number;
    /** Increments on each line jump so re-clicking the same line scrolls again. */
    readonly jumpToken?: number;
    readonly source?: boolean;
  };
  /** A chat link whose scope couldn't be loaded. */
  readonly outside?: {
    readonly path: string;
    readonly line?: number;
  };
  /** A folder revealed via directory fallback from a chat link (chat-file-links A3). */
  readonly selectedFolder?: {
    readonly root: FileRoot;
    readonly path: string;
    readonly workspace?: string;
  };
  /**
   * Expanded folders per root, kept while another root is shown: `session`,
   * or a workspace folder's actual directory.
   */
  readonly expandedByRoot?: Readonly<Record<string, readonly string[]>>;
  /** Wide layout: whether the tree column shows (default true). */
  readonly treeOpen?: boolean;
  /** Narrow layout: which side this tab was on. */
  readonly narrowView?: "tree" | "preview";
}

function toPlace(place: FileRoot | FilesPlace): FilesPlace {
  return typeof place === "string" ? { root: place } : place;
}

function expandedKey(place: FilesPlace): string {
  return place.root === "workspace"
    ? (place.workspace ?? "workspace")
    : place.root;
}

export function samePlace(a: FilesPlace, b: FilesPlace): boolean {
  return (
    a.root === b.root && (a.root !== "workspace" || a.workspace === b.workspace)
  );
}

/** The root a tab shows: the session area when the chat has no project. */
export function shownRoot(
  state: FilesTabState,
  workspaceBound: boolean,
): FileRoot {
  if (!workspaceBound) return "session";
  return state.root ?? "workspace";
}

/** The root and folder a tab shows; a folder no longer selected falls back to the primary. */
export function shownPlace(
  state: FilesTabState,
  scope: {
    readonly workspaceDirectory: string | null;
    readonly additionalWorkspaceDirectories?: readonly string[];
    readonly remote?: boolean;
  },
): FilesPlace {
  const primary = scope.workspaceDirectory;
  if (primary === null || state.root === "session") return { root: "session" };
  const folder =
    state.workspace !== undefined &&
    (scope.remote || selectedFolders(scope).includes(state.workspace))
      ? state.workspace
      : primary;
  return { root: "workspace", workspace: folder };
}

export function expandedDirs(
  state: FilesTabState,
  place: FileRoot | FilesPlace,
): readonly string[] {
  return state.expandedByRoot?.[expandedKey(toPlace(place))] ?? [];
}

export function withExpanded(
  state: FilesTabState,
  place: FileRoot | FilesPlace,
  dirs: readonly string[],
): FilesTabState {
  return {
    ...state,
    expandedByRoot: {
      ...state.expandedByRoot,
      [expandedKey(toPlace(place))]: dirs,
    },
  };
}

/**
 * Names `primary` wherever a workspace ref carries no folder (state made
 * before the scope was known, or by a link into the primary folder). Returns
 * the same object when nothing changes.
 */
export function withPrimaryFolder(
  state: FilesTabState,
  primary: string | null,
): FilesTabState {
  if (primary === null) return state;
  const legacy = state.expandedByRoot?.workspace;
  const preview =
    state.preview?.root === "workspace" &&
    state.preview.workspace === undefined;
  const selected =
    state.selectedFolder?.root === "workspace" &&
    state.selectedFolder.workspace === undefined;
  if (legacy === undefined && !preview && !selected) return state;
  let next: FilesTabState = state;
  if (legacy !== undefined) {
    const { workspace: _legacy, ...rest } = state.expandedByRoot ?? {};
    next = {
      ...next,
      expandedByRoot: {
        ...rest,
        [primary]: [...new Set([...(rest[primary] ?? []), ...legacy])],
      },
    };
  }
  if (preview && next.preview)
    next = { ...next, preview: { ...next.preview, workspace: primary } };
  if (selected && next.selectedFolder)
    next = {
      ...next,
      selectedFolder: { ...next.selectedFolder, workspace: primary },
    };
  return next;
}

/** Shows another root; the workspace one names its folder. */
export function withPlace(
  state: FilesTabState,
  place: FilesPlace,
): FilesTabState {
  const { workspace: _previous, ...rest } = state;
  return {
    ...rest,
    root: place.root,
    ...(place.root === "workspace" && place.workspace !== undefined
      ? { workspace: place.workspace }
      : {}),
    outside: undefined,
    selectedFolder: undefined,
  };
}

/**
 * After a selection change nothing of a removed folder may remain (04 §2.1);
 * folders still selected keep their preview and open folders. Without
 * `removed`, every workspace folder goes (a move or removal of the project).
 */
export function withoutProject(
  state: FilesTabState,
  removed?: ReadonlySet<string>,
): FilesTabState {
  const gone = (folder: string | undefined): boolean =>
    removed === undefined || (folder !== undefined && removed.has(folder));
  const expanded = Object.fromEntries(
    Object.entries(state.expandedByRoot ?? {}).filter(
      ([key]) =>
        key === "session" ||
        (removed !== undefined && key !== "workspace" && !removed.has(key)),
    ),
  );
  const { workspace, ...rest } = state;
  return {
    ...rest,
    ...(workspace !== undefined && !gone(workspace) ? { workspace } : {}),
    expandedByRoot: expanded,
    ...(state.preview?.root === "workspace" && gone(state.preview.workspace)
      ? { preview: undefined, narrowView: "tree" as const }
      : {}),
    ...(state.selectedFolder?.root === "workspace" &&
    gone(state.selectedFolder.workspace)
      ? { selectedFolder: undefined }
      : {}),
  };
}

function placeOf(ref: {
  readonly root: FileRoot;
  readonly workspace?: string;
}): FilesPlace {
  return ref.root === "workspace" && ref.workspace !== undefined
    ? { root: "workspace", workspace: ref.workspace }
    : { root: ref.root };
}

function showing(state: FilesTabState, place: FilesPlace): FilesTabState {
  const { workspace: _previous, ...rest } = state;
  return {
    ...rest,
    root: place.root,
    ...(place.workspace === undefined ? {} : { workspace: place.workspace }),
  };
}

/**
 * `openFile(ref)` (06 §4): show the file and unfold its folders, keeping the
 * folders already open.
 */
export function withOpenedFile(
  state: FilesTabState,
  ref: OpenFileRef,
): FilesTabState {
  if (ref.root !== "host") {
    const place = placeOf({ root: ref.root, workspace: ref.workspace });
    const open = new Set(expandedDirs(state, place));
    for (const dir of ancestorDirs(ref.path)) open.add(dir);
    state = {
      ...showing(withExpanded(state, place, [...open]), place),
      selectedFolder: undefined,
    };
  }
  return {
    ...state,
    preview: {
      root: ref.root,
      path: ref.path,
      ...(ref.root === "workspace" && ref.workspace !== undefined
        ? { workspace: ref.workspace }
        : {}),
      ...(ref.line !== undefined
        ? { line: ref.line, jumpToken: (state.preview?.jumpToken ?? 0) + 1 }
        : {}),
    },
    outside: undefined,
    narrowView: "preview",
  };
}

/** Shows the outside-root explanation for a chat link outside Workspace and Session. */
export function withOpenedOutside(
  state: FilesTabState,
  outside: { readonly path: string; readonly line?: number },
): FilesTabState {
  return {
    ...state,
    preview: undefined,
    outside,
    selectedFolder: undefined,
    narrowView: "preview",
  };
}

/** Reveals and selects a directory when a chat link points at a folder (A3). */
export function withOpenedFolder(
  state: FilesTabState,
  ref: Pick<FileRef, "root" | "path"> & { readonly workspace?: string },
): FilesTabState {
  const place = placeOf(ref);
  const open = new Set(expandedDirs(state, place));
  for (const dir of ancestorDirs(ref.path)) open.add(dir);
  if (ref.path !== "") open.add(ref.path);
  return {
    ...showing(withExpanded(state, place, [...open]), place),
    preview: undefined,
    outside: undefined,
    selectedFolder: {
      root: ref.root,
      path: ref.path,
      ...(place.workspace === undefined ? {} : { workspace: place.workspace }),
    },
    treeOpen: true,
    narrowView: "tree",
  };
}

function target(place: FilesPlace, dir: string): WatchTarget {
  return place.workspace === undefined
    ? { root: place.root, dir }
    : { root: place.root, dir, workspace: place.workspace };
}

/**
 * What the visible tab wants watched, most important first (06 §2.2 item 2):
 * the shown root, the previewed file's folder, then open folders from the
 * shallowest. A folder is watched only while every ancestor is open, since a
 * collapsed one shows nothing.
 */
export function watchTargets(
  state: FilesTabState,
  shown: FileRoot | FilesPlace,
  onDemand = false,
): WatchTarget[] {
  const place = toPlace(shown);
  const targets: WatchTarget[] = [target(place, "")];
  if (state.preview && state.preview.root !== "host")
    targets.push(
      target(
        placeOf({
          root: state.preview.root,
          workspace: state.preview.workspace,
        }),
        parentDir(state.preview.path),
      ),
    );
  const open = new Set(expandedDirs(state, place));
  const visible = [...open]
    .filter((dir) => ancestorDirs(dir).every((ancestor) => open.has(ancestor)))
    .sort(
      (left, right) => depth(left) - depth(right) || left.localeCompare(right),
    );
  for (const dir of visible) targets.push(target(place, dir));
  const seen = new Set<string>();
  return targets
    .filter((item) => {
      const key = refKey(item.root, item.dir, item.workspace);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, onDemand ? undefined : FILE_WATCH_MAX_TARGETS);
}

function depth(dir: string): number {
  return dir.split("/").length;
}
