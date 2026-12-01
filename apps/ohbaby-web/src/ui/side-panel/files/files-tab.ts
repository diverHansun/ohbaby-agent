import type { FileRef, FileRoot, WatchTarget } from "ohbaby-sdk";
import { FILE_WATCH_MAX_TARGETS } from "ohbaby-sdk";
import type { PreviewRoot } from "../../../api/daemon/session-files.js";
import { ancestorDirs, parentDir, refKey } from "./file-paths.js";

export interface OpenFileRef {
  readonly root: PreviewRoot;
  readonly path: string;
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
  /** The one file this tab previews. */
  readonly preview?: {
    readonly root: PreviewRoot;
    readonly path: string;
    readonly line?: number;
    /** Increments on each line jump so re-clicking the same line scrolls again. */
    readonly jumpToken?: number;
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
  };
  /** Expanded folders per root, kept while the other root is shown. */
  readonly expandedByRoot?: {
    readonly workspace?: readonly string[];
    readonly session?: readonly string[];
  };
  /** Wide layout: whether the tree column shows (default true). */
  readonly treeOpen?: boolean;
  /** Narrow layout: which side this tab was on. */
  readonly narrowView?: "tree" | "preview";
}

/** The root a tab shows: the session area when the chat has no project. */
export function shownRoot(
  state: FilesTabState,
  workspaceBound: boolean,
): FileRoot {
  if (!workspaceBound) return "session";
  return state.root ?? "workspace";
}

export function expandedDirs(
  state: FilesTabState,
  root: FileRoot,
): readonly string[] {
  return state.expandedByRoot?.[root] ?? [];
}

export function withExpanded(
  state: FilesTabState,
  root: FileRoot,
  dirs: readonly string[],
): FilesTabState {
  return {
    ...state,
    expandedByRoot: { ...state.expandedByRoot, [root]: dirs },
  };
}

/** After a move or removal nothing of the old project may remain (04 §2.1). */
export function withoutProject(state: FilesTabState): FilesTabState {
  const { workspace: _dropped, ...rest } = state.expandedByRoot ?? {};
  return {
    ...state,
    expandedByRoot: rest,
    ...(state.preview?.root === "workspace"
      ? { preview: undefined, narrowView: "tree" as const }
      : {}),
    ...(state.selectedFolder?.root === "workspace"
      ? { selectedFolder: undefined }
      : {}),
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
    const open = new Set(expandedDirs(state, ref.root));
    for (const dir of ancestorDirs(ref.path)) open.add(dir);
    state = {
      ...withExpanded(state, ref.root, [...open]),
      root: ref.root,
      selectedFolder: undefined,
    };
  }
  return {
    ...state,
    preview: {
      root: ref.root,
      path: ref.path,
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
  ref: Pick<FileRef, "root" | "path">,
): FilesTabState {
  const open = new Set(expandedDirs(state, ref.root));
  for (const dir of ancestorDirs(ref.path)) open.add(dir);
  if (ref.path !== "") open.add(ref.path);
  return {
    ...withExpanded(state, ref.root, [...open]),
    root: ref.root,
    preview: undefined,
    outside: undefined,
    selectedFolder: { root: ref.root, path: ref.path },
    treeOpen: true,
    narrowView: "tree",
  };
}

/**
 * What the visible tab wants watched, most important first (06 §2.2 item 2):
 * the shown root, the previewed file's folder, then open folders from the
 * shallowest. A folder is watched only while every ancestor is open, since a
 * collapsed one shows nothing.
 */
export function watchTargets(
  state: FilesTabState,
  root: FileRoot,
): WatchTarget[] {
  const targets: WatchTarget[] = [{ root, dir: "" }];
  if (state.preview && state.preview.root !== "host")
    targets.push({
      root: state.preview.root,
      dir: parentDir(state.preview.path),
    });
  const open = new Set(expandedDirs(state, root));
  const visible = [...open]
    .filter((dir) => ancestorDirs(dir).every((ancestor) => open.has(ancestor)))
    .sort(
      (left, right) => depth(left) - depth(right) || left.localeCompare(right),
    );
  for (const dir of visible) targets.push({ root, dir });
  const seen = new Set<string>();
  return targets
    .filter((target) => {
      const key = refKey(target.root, target.dir);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, FILE_WATCH_MAX_TARGETS);
}

function depth(dir: string): number {
  return dir.split("/").length;
}
