import { ChevronsDownUp } from "lucide-react";
import type { DirectoryEntry, FileRoot } from "ohbaby-sdk";
import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "../../shared/IconButton.js";
import type { MenuAnchor } from "../../shared/Menu.js";
import { FileTree, TreeMessage, isDeadLink } from "./FileTree.js";
import { FileViewer, ViewerEmpty, type ViewerAction } from "./FileViewer.js";
import { RootPicker } from "./RootPicker.js";
import { ancestorDirs, folderName, parentDir } from "./file-paths.js";
import type { FilesStore } from "./files-store.js";
import {
  type FilesTabState,
  expandedDirs,
  shownRoot,
  withExpanded,
  withOpenedFile,
} from "./files-tab.js";

/** Below this the page is one column (03 §5), measured on the page itself. */
export const FILES_NARROW_WIDTH = 560;
const TREE_MIN_WIDTH = 180;
const TREE_MAX_WIDTH = 320;
const TREE_KEYBOARD_STEP = 16;
// Shared by every Files tab of this page load, like a column width in an IDE.
let treeWidthPreference = 240;

function useNarrow(): [(element: HTMLDivElement | null) => void, boolean] {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = (): void => {
      setNarrow(element.getBoundingClientRect().width < FILES_NARROW_WIDTH);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return (): void => {
      observer.disconnect();
    };
  }, [element]);
  return [setElement, narrow];
}

/** Folders the tree shows: the root and each open folder whose parents are open. */
function shownDirs(expanded: readonly string[]): string[] {
  const open = new Set(expanded);
  return [
    "",
    ...expanded.filter((dir) =>
      ancestorDirs(dir).every((ancestor) => open.has(ancestor)),
    ),
  ];
}

/**
 * The Files page (03 §4): preview on the left, the tree of one root on the
 * right, one column below 560 px. What it shows lives in the tab state; the
 * files themselves come from the shared `FilesStore`.
 */
export function FilesView(props: {
  readonly store: FilesStore;
  readonly state: FilesTabState;
  readonly onChange: (state: FilesTabState) => void;
  /** Finder / Explorer / File Manager while “Open in” is available. */
  readonly fileManager?: string;
  readonly onMenu?: (
    entry: DirectoryEntry & {
      readonly root: FileRoot;
      readonly rootPath: string;
    },
    anchor: MenuAnchor,
  ) => void;
  readonly onDownload: (ref: ViewerAction) => void;
}): ReactElement {
  const { store, state, onChange } = props;
  useSyncExternalStore(store.subscribe, store.getVersion);
  const scope = store.scope;
  const bound = scope.workspaceDirectory !== null;
  const root = shownRoot(state, bound);
  const expanded = expandedDirs(state, root);
  const preview =
    state.preview && (state.preview.root === "session" || bound)
      ? state.preview
      : undefined;
  const previewEntry = preview
    ? store
        .directory(preview.root, parentDir(preview.path))
        ?.listing?.entries.find((entry) => entry.path === preview.path)
    : undefined;
  const [pageRef, narrow] = useNarrow();
  const [treeWidth, setTreeWidth] = useState(treeWidthPreference);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  // Coming back to a tab: show the cache at once and read it again quietly.
  const ready = scope.status === "ready";
  useEffect(() => {
    if (!ready) return;
    for (const dir of shownDirs(expanded))
      if (store.directory(root, dir)?.listing)
        store.loadDirectory(root, dir, { silent: true });
    if (preview && store.preview(preview.root, preview.path)?.content)
      store.loadPreview(preview.root, preview.path, { silent: true });
    // Only on mount, a new store or a new generation.
  }, [store, ready, scope.fileGeneration]);

  // Anything shown that was never read (or was dropped) is read now.
  const version = store.getVersion();
  useEffect(() => {
    if (!ready) return;
    for (const dir of shownDirs(expanded))
      if (!store.directory(root, dir)) store.loadDirectory(root, dir);
    if (!preview || store.preview(preview.root, preview.path)) return;
    // The folder's listing says whether the file is a link that must not be
    // followed, so the preview waits for it (04 §1).
    const folder = store.directory(preview.root, parentDir(preview.path));
    if (!folder) {
      store.loadDirectory(preview.root, parentDir(preview.path));
      return;
    }
    if (folder.loading && !folder.listing) return;
    if (previewEntry && isDeadLink(previewEntry)) return;
    store.loadPreview(preview.root, preview.path);
  }, [store, ready, version, root, expanded, preview, previewEntry]);

  if (scope.status === "error")
    return (
      <div className="ohb-files-view" ref={pageRef}>
        <TreeMessage
          title="Couldn't load files."
          actions={[
            {
              label: "Retry",
              onClick: () => {
                store.refreshScope();
              },
            },
          ]}
        />
      </div>
    );
  if (!ready) return <div className="ohb-files-view" ref={pageRef} />;

  const workspaceName =
    scope.workspaceDirectory === null
      ? undefined
      : folderName(scope.workspaceDirectory);
  const rootPath = (entryRoot: FileRoot, dir: string): string | undefined =>
    store.directory(entryRoot, dir)?.listing?.rootPath ??
    store.directory(entryRoot, "")?.listing?.rootPath;

  const view = narrow
    ? preview && state.narrowView !== "tree"
      ? "preview"
      : "tree"
    : "both";
  // The tree hides only while there is something to read beside it.
  const treeShown =
    view === "tree" ||
    (view === "both" && (state.treeOpen !== false || !preview));

  const tree = (
    <div
      className="ohb-files-tree-column"
      style={view === "both" ? { width: treeWidth } : undefined}
    >
      <div className="ohb-files-tree-header">
        <RootPicker
          root={root}
          workspaceName={workspaceName}
          onSelect={(next) => {
            onChange({ ...state, root: next });
          }}
        />
        <IconButton
          label="Collapse folders"
          disabled={expanded.length === 0}
          onClick={() => {
            onChange(withExpanded(state, root, []));
          }}
        >
          <ChevronsDownUp aria-hidden="true" size={14} />
        </IconButton>
      </div>
      <div className="ohb-files-tree-body">
        <FileTree
          store={store}
          root={root}
          expanded={expanded}
          selectedPath={preview?.root === root ? preview.path : undefined}
          fileManager={props.fileManager}
          onToggle={(dir, open) => {
            onChange(
              withExpanded(
                state,
                root,
                open
                  ? [...expanded.filter((item) => item !== dir), dir]
                  : expanded.filter((item) => item !== dir),
              ),
            );
          }}
          onOpen={(entry) => {
            onChange({
              ...state,
              preview: { root, path: entry.path },
              narrowView: "preview",
            });
          }}
          onMenu={
            props.onMenu
              ? (entry, anchor) => {
                  const path = rootPath(root, parentDir(entry.path));
                  if (path !== undefined)
                    props.onMenu?.({ ...entry, root, rootPath: path }, anchor);
                }
              : undefined
          }
          onShowSession={() => {
            onChange({ ...state, root: "session" });
          }}
        />
      </div>
    </div>
  );

  const viewer = preview ? (
    <FileViewer
      key={`${preview.root}:${preview.path}`}
      store={store}
      preview={preview}
      entry={previewEntry}
      narrow={view === "preview"}
      treeOpen={view === "both" ? treeShown : undefined}
      fileManager={props.fileManager}
      onToggleTree={() => {
        onChange({ ...state, treeOpen: !treeShown });
      }}
      onBack={() => {
        onChange({ ...state, narrowView: "tree" });
      }}
      onClose={() => {
        onChange({ ...state, preview: undefined, narrowView: "tree" });
      }}
      onOpenFile={(ref) => {
        onChange(withOpenedFile(state, ref));
      }}
      onDownload={props.onDownload}
    />
  ) : (
    <ViewerEmpty />
  );

  const setWidth = (width: number): void => {
    const next = Math.round(
      Math.min(TREE_MAX_WIDTH, Math.max(TREE_MIN_WIDTH, width)),
    );
    treeWidthPreference = next;
    setTreeWidth(next);
  };

  return (
    <div
      ref={pageRef}
      className={`ohb-files-view${view === "both" ? " is-wide" : " is-narrow"}`}
    >
      {view !== "tree" ? (
        <div className="ohb-files-preview-column">{viewer}</div>
      ) : null}
      {view === "both" && treeShown ? (
        <div
          className="ohb-files-divider"
          role="separator"
          aria-label="Resize file tree"
          aria-orientation="vertical"
          aria-valuemin={TREE_MIN_WIDTH}
          aria-valuemax={TREE_MAX_WIDTH}
          aria-valuenow={treeWidth}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            setWidth(
              treeWidth +
                (event.key === "ArrowLeft"
                  ? TREE_KEYBOARD_STEP
                  : -TREE_KEYBOARD_STEP),
            );
            event.preventDefault();
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { startX: event.clientX, startWidth: treeWidth };
          }}
          onPointerMove={(event) => {
            if (!drag.current) return;
            setWidth(
              drag.current.startWidth + drag.current.startX - event.clientX,
            );
          }}
          onPointerUp={() => {
            drag.current = null;
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
        />
      ) : null}
      {treeShown ? tree : null}
    </div>
  );
}
