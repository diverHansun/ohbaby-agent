import { useI18n } from "../../../i18n/index.js";
import { ChevronsDownUp, ArrowUp, RefreshCw } from "lucide-react";
import type {
  ExternalOpenAppId,
  ExternalOpenCapabilities,
  FileRoot,
} from "ohbaby-sdk";
import {
  type ComponentType,
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "../../shared/IconButton.js";
import { anchorBelow, type MenuAnchor } from "../../shared/Menu.js";
import { downloadVisual } from "../../shared/visual-file.js";
import { FileMenu } from "./FileMenu.js";
import {
  FileTree,
  TreeMessage,
  isDeadLink,
  isDirectoryEntry,
} from "./FileTree.js";
import {
  FileViewer,
  OutsideViewer,
  ViewerEmpty,
  type ViewerAction,
} from "./FileViewer.js";
import { RootPicker } from "./RootPicker.js";
import {
  absolutePath,
  ancestorDirs,
  baseName,
  folderName,
  parentDir,
} from "./file-paths.js";
import type { FilesStore } from "./files-store.js";
import {
  type FilesPlace,
  type FilesTabState,
  expandedDirs,
  samePlace,
  shownPlace,
  withExpanded,
  withOpenedFile,
  withOpenedFolder,
  withPlace,
  withPrimaryFolder,
} from "./files-tab.js";
import { isVisualFile } from "./file-format.js";
import { fileManagerName } from "./use-files-panel.js";
import {
  type StagedVisual,
  type VisualPreviewProps,
  VisualStage,
  useVisualStage,
} from "./VisualStage.js";

/** Below this the page is one column (03 §5), measured on the page itself. */
export const FILES_NARROW_WIDTH = 560;
const TREE_MIN_WIDTH = 180;
const TREE_MAX_WIDTH = 320;
const TREE_KEYBOARD_STEP = 16;
// Shared by every Files tab of this page load, like a column width in an IDE.
let treeWidthPreference = 240;

function useNarrow(): [
  (element: HTMLDivElement | null) => void,
  boolean,
  HTMLDivElement | null,
] {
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
  return [setElement, narrow, element];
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

/** Use the tree's spelling for a file the Windows daemon successfully read. */
function listedWindowsPath(
  store: FilesStore,
  ref: { root: FileRoot; path: string; workspace?: string },
): string {
  const rootPath =
    ref.root === "workspace"
      ? store.folderOf(ref.root, ref.workspace)
      : store.scope.sessionRootPath;
  if (!rootPath || !/^(?:[a-z]:[\\/]|\\\\)/iu.test(rootPath)) return ref.path;

  const requested: string[] = [];
  const listed: string[] = [];
  for (const name of ref.path.split("/")) {
    const listing = store.directory(
      ref.root,
      requested.join("/"),
      ref.workspace,
    )?.listing;
    if (!listing || listing.truncated) return ref.path;
    const entry =
      listing.entries.find((item) => item.name === name) ??
      listing.entries.find(
        (item) => item.name.toLowerCase() === name.toLowerCase(),
      );
    if (!entry) return ref.path;
    requested.push(name);
    listed.push(entry.name);
  }
  return listed.join("/");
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
  /** External apps for “Open in”; absent hides the group. */
  readonly targets?: ExternalOpenCapabilities;
  /** A menu opens: the list of external apps may be stale. */
  readonly onMenuOpen?: () => void;
  readonly onOpenIn?: (
    ref: ViewerAction,
    target: ExternalOpenAppId,
    label: string,
  ) => void;
  readonly onCopy?: (text: string) => void;
  readonly onDownload: (ref: ViewerAction) => void;
  /** Runs this chat's Visuals; absent, they show as source. */
  readonly visualPreview?: ComponentType<VisualPreviewProps>;
  /** A Visual that starts unseen in this tab, over what it shows now. */
  readonly staged?: StagedVisual;
  /** Nobody sees this page yet: it reads nothing and keeps its tab as it is. */
  readonly preparing?: boolean;
  readonly onStaged?: (id: string, failure?: string) => void;
}): ReactElement {
  const { t } = useI18n();
  const { store, state, onChange, staged } = props;
  const preparing = props.preparing === true;
  const fileManager = fileManagerName(props.targets);
  const draft = store.rootSessionId === "draft";
  const previewMenuTrigger = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{
    readonly ref: ViewerAction;
    readonly name: string;
    readonly absolutePath: string;
    readonly relativePath?: string;
    readonly anchor: MenuAnchor;
    /** The row or button to focus again when the menu closes. */
    readonly trigger: HTMLElement | null;
    /** A menu from another generation would copy or open the old project's file. */
    readonly generation: string | undefined;
  }>();
  useSyncExternalStore(store.subscribe, store.getVersion);
  const scope = store.scope;
  const bound = scope.workspaceDirectory !== null;
  const shown = shownPlace(state, scope);
  const root = shown.root;
  const folder = shown.workspace;
  const parent = folder
    ?.replace(/[^/\\]+[/\\]?$/u, "")
    .replace(/([^:/\\])[/\\]$/u, "$1");
  const navigate = (workspace: string): void => {
    onChange(withPlace(state, { root: "workspace", workspace }));
  };
  const place: FilesPlace =
    folder === undefined ? { root } : { root, workspace: folder };
  const expanded = expandedDirs(state, place);
  const preview =
    state.preview && (state.preview.root !== "workspace" || bound)
      ? state.preview
      : undefined;
  // The previewed file's own folder: a preview from before the selection
  // was known names none and means the primary one.
  const previewPlace: FilesPlace | undefined =
    preview && preview.root !== "host"
      ? preview.root === "workspace"
        ? {
            root: "workspace",
            workspace:
              preview.workspace ?? scope.workspaceDirectory ?? undefined,
          }
        : { root: preview.root }
      : undefined;
  const previewEntry =
    preview && preview.root !== "host"
      ? store
          .directory(preview.root, parentDir(preview.path), preview.workspace)
          ?.listing?.entries.find((entry) => entry.path === preview.path)
      : undefined;
  const [pageRef, narrow, page] = useNarrow();
  // Back from a narrow preview: the keyboard lands on the file it left (04 §1).
  const backToTree = useRef(false);
  useLayoutEffect(() => {
    if (!backToTree.current) return;
    const row = page?.querySelector<HTMLElement>(
      '[role="treeitem"][tabindex="0"]',
    );
    if (!row) return;
    backToTree.current = false;
    row.focus({ preventScroll: true });
    if (typeof row.scrollIntoView === "function")
      row.scrollIntoView({ block: "nearest" });
  });
  // The chat moved: the open menu names a file of the old project.
  const generation = scope.fileGeneration;
  useEffect(() => {
    setMenu((current) =>
      current && current.generation !== generation ? undefined : current,
    );
  }, [generation]);
  const [treeWidth, setTreeWidth] = useState(treeWidthPreference);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  // Refs without a folder mean the primary one: name it once it is known.
  const ready = scope.status === "ready";
  const { onStaged } = props;
  useEffect(() => {
    if (staged && !ready) onStaged?.(staged.id, t("panel.filesError"));
  }, [staged, ready, onStaged, t]);
  useEffect(() => {
    if (!ready || preparing) return;
    const pinned = withPrimaryFolder(state, scope.workspaceDirectory);
    if (pinned !== state) onChange(pinned);
  }, [ready, preparing, state, scope.workspaceDirectory, onChange]);

  // Coming back to a tab: show the cache at once and read it again quietly.
  // A Visual that just started was read for that, so only its folders are.
  const justRead = useRef(preparing);
  useEffect(() => {
    if (!ready || preparing) return;
    const skipPreview = justRead.current;
    justRead.current = false;
    for (const dir of shownDirs(expanded))
      if (store.directory(root, dir, folder)?.listing)
        store.loadDirectory(root, dir, { silent: true, workspace: folder });
    if (
      !skipPreview &&
      preview &&
      store.preview(preview.root, preview.path, preview.workspace)?.content
    )
      store.loadPreview(preview.root, preview.path, {
        silent: true,
        workspace: preview.workspace,
      });
    // Only once shown, a new store or a new generation.
  }, [store, ready, preparing, scope.fileGeneration]);

  // Anything shown that was never read (or was dropped) is read now.
  const version = store.getVersion();
  useEffect(() => {
    if (!ready || preparing) return;
    for (const dir of shownDirs(expanded))
      if (!store.directory(root, dir, folder))
        store.loadDirectory(root, dir, { workspace: folder });
    if (!preview) return;
    const workspace = preview.workspace;
    const previewState = store.preview(preview.root, preview.path, workspace);
    if (preview.root === "host") {
      if (!previewState) store.loadPreview(preview.root, preview.path);
      return;
    }
    if (previewEntry && isDirectoryEntry(previewEntry)) {
      onChange(
        withOpenedFolder(state, {
          root: preview.root,
          path: preview.path,
          ...(previewPlace?.workspace === undefined
            ? {}
            : { workspace: previewPlace.workspace }),
        }),
      );
      return;
    }
    if (previewState?.content) {
      const listedPath = listedWindowsPath(store, {
        root: preview.root,
        path: preview.path,
        workspace,
      });
      if (listedPath !== preview.path) {
        const listedFolders = ancestorDirs(listedPath);
        const folderSpellings = new Map(
          ancestorDirs(preview.path).map((dir, index) => [
            dir,
            listedFolders[index],
          ]),
        );
        const placeOfPreview = previewPlace ?? { root: preview.root };
        const folders = expandedDirs(state, placeOfPreview).map(
          (dir) => folderSpellings.get(dir) ?? dir,
        );
        onChange({
          ...withExpanded(state, placeOfPreview, [...new Set(folders)]),
          preview: { ...preview, path: listedPath },
        });
      }
    }
    if (previewState) return;
    // The folder's listing says whether the file is a link that must not be
    // followed, so the preview waits for it (04 §1).
    const parent = store.directory(
      preview.root,
      parentDir(preview.path),
      workspace,
    );
    if (!parent) {
      store.loadDirectory(preview.root, parentDir(preview.path), {
        workspace,
      });
      return;
    }
    if (parent.loading && !parent.listing) return;
    if (previewEntry && isDeadLink(previewEntry)) return;
    store.loadPreview(preview.root, preview.path, { workspace });
  }, [
    store,
    ready,
    preparing,
    version,
    root,
    folder,
    previewPlace?.workspace,
    expanded,
    preview,
    previewEntry,
    state,
    onChange,
  ]);

  const outside =
    state.outside ??
    (preview &&
    store.preview(preview.root, preview.path, preview.workspace)?.error ===
      "local-only"
      ? preview
      : undefined);
  const hasViewer = preview !== undefined || outside !== undefined;
  const view = narrow
    ? hasViewer && state.narrowView !== "tree"
      ? "preview"
      : "tree"
    : "both";

  const Preview = props.visualPreview;
  const visual =
    Preview && ready && !outside && preview && isVisualFile(preview)
      ? preview
      : undefined;
  const visualState = visual && store.preview(visual.root, visual.path);
  const visualContent = visualState?.content;
  const visualText =
    visualContent?.kind === "text" ? visualContent.text : undefined;
  // Deleted, refused or no longer a text: what ran before goes too.
  const unreadable =
    (visualState?.error !== undefined && visualState.error !== "failed") ||
    (visualContent !== undefined && visualText === undefined) ||
    (previewEntry !== undefined && isDeadLink(previewEntry));
  // The preview whose source the user asked for; opening a file again makes a
  // new one, which shows the Visual. A link to a line wants the source.
  const [sourceOf, setSourceOf] = useState<FilesTabState["preview"]>();
  const source =
    visual !== undefined && (visual.line !== undefined || visual === sourceOf);
  const stageShown = visual !== undefined || staged !== undefined;
  // Behind the tree of a narrow page the Visual goes on, unseen.
  const behindTree = view === "tree" && visual !== undefined;
  const stageHidden = behindTree || source;
  const stage = useVisualStage({
    path: unreadable ? undefined : visual?.path,
    text: visualText,
    staged,
    onStaged: props.onStaged,
    hidden: stageHidden,
  });
  /** The Visual whose download failed. */
  const [unsaved, setUnsaved] = useState<string>();
  /** The Visual the user left for the tree: coming back is their own doing. */
  const leftVisual = useRef<string>(undefined);

  if (
    scope.status === "error" &&
    (!state.outside || (narrow && state.narrowView === "tree"))
  )
    return (
      <div className="ohb-files-view" ref={pageRef}>
        <TreeMessage
          title={t("panel.filesError")}
          actions={[
            {
              label: t("common.retry"),
              onClick: (): void => {
                store.refreshScope();
              },
            },
          ]}
        />
      </div>
    );
  if (!ready && !state.outside)
    return <div className="ohb-files-view" ref={pageRef} />;

  const rootPath = (
    entryRoot: FileRoot,
    dir: string,
    workspace?: string,
  ): string | undefined =>
    store.directory(entryRoot, dir, workspace)?.listing?.rootPath ??
    store.directory(entryRoot, "", workspace)?.listing?.rootPath ??
    store.folderOf(entryRoot, workspace);

  // The tree hides only while there is something to read beside it.
  const treeShown =
    ready &&
    (view === "tree" ||
      (view === "both" && (state.treeOpen !== false || !hasViewer)));

  const tree = (
    <div
      className="ohb-files-tree-column"
      style={view === "both" ? { width: treeWidth } : undefined}
    >
      <div className="ohb-files-tree-header">
        <RootPicker
          place={place}
          draft={draft}
          workspaceDirectory={scope.workspaceDirectory}
          additionalWorkspaceDirectories={scope.additionalWorkspaceDirectories}
          onSelect={(next) => {
            onChange(withPlace(state, next));
          }}
        />
        {store.onDemand && (
          <IconButton
            label={t("panel.refreshFiles")}
            onClick={() => {
              store.refreshVisible();
            }}
          >
            <RefreshCw aria-hidden="true" size={14} />
          </IconButton>
        )}
        <IconButton
          label={t("panel.collapse")}
          disabled={expanded.length === 0}
          onClick={() => {
            onChange(withExpanded(state, place, []));
          }}
        >
          <ChevronsDownUp aria-hidden="true" size={14} />
        </IconButton>
      </div>
      {store.remote && folder && (
        <div className="ohb-files-address">
          <IconButton
            label={t("panel.parentFolder")}
            disabled={!parent || parent === folder}
            onClick={() => {
              if (parent) navigate(parent);
            }}
          >
            <ArrowUp aria-hidden="true" size={14} />
          </IconButton>
          <input
            key={folder}
            aria-label={t("ssh.path")}
            defaultValue={folder}
            onFocus={(event) => {
              event.currentTarget.select();
            }}
            onKeyDown={(event) => {
              const field = event.currentTarget;
              if (event.key === "Escape") {
                event.preventDefault();
                field.value = folder;
                field.blur();
              } else if (
                event.key === "Enter" &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                const next = field.value;
                if (!/^(?:\/|[a-z]:[\\/])/iu.test(next)) {
                  field.setCustomValidity(t("ssh.absolute"));
                  field.reportValidity();
                  return;
                }
                field.blur();
                navigate(next);
              }
            }}
            onChange={(event) => {
              event.currentTarget.setCustomValidity("");
            }}
            onBlur={(event) => {
              event.currentTarget.value = folder;
            }}
          />
        </div>
      )}
      <div className="ohb-files-tree-body">
        <FileTree
          store={store}
          root={root}
          workspace={folder}
          expanded={expanded}
          selectedPath={
            previewPlace && samePlace(previewPlace, place)
              ? preview?.path
              : undefined
          }
          selectedFolderPath={
            state.selectedFolder &&
            samePlace(
              {
                root: state.selectedFolder.root,
                workspace:
                  state.selectedFolder.workspace ??
                  scope.workspaceDirectory ??
                  undefined,
              },
              place,
            )
              ? state.selectedFolder.path
              : undefined
          }
          fileManager={fileManager}
          onToggle={(dir, open) => {
            onChange({
              ...withExpanded(
                state,
                place,
                open
                  ? [...expanded.filter((item) => item !== dir), dir]
                  : expanded.filter((item) => item !== dir),
              ),
              selectedFolder: undefined,
            });
          }}
          onOpen={(entry) => {
            backToTree.current = false;
            onChange({
              ...state,
              preview: {
                root,
                path: entry.path,
                ...(folder === undefined ? {} : { workspace: folder }),
              },
              outside: undefined,
              selectedFolder: undefined,
              narrowView: "preview",
            });
          }}
          onMenu={(entry, anchor) => {
            const path = rootPath(root, parentDir(entry.path), folder);
            if (path === undefined) return;
            const focused =
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
            props.onMenuOpen?.();
            setMenu({
              ref: {
                root,
                path: entry.path,
                ...(folder === undefined ? {} : { workspace: folder }),
              },
              name: entry.name,
              absolutePath: absolutePath(path, entry.path),
              relativePath: entry.path,
              anchor,
              trigger:
                focused?.closest<HTMLElement>('[role="treeitem"]') ?? null,
              generation,
            });
          }}
          onShowSession={() => {
            onChange({ ...state, root: "session" });
          }}
        />
      </div>
    </div>
  );

  const previewRootPath =
    preview && preview.root !== "host"
      ? rootPath(preview.root, parentDir(preview.path), preview.workspace)
      : undefined;
  const previewPath =
    preview?.root === "host"
      ? preview.path
      : preview && previewRootPath !== undefined
        ? absolutePath(previewRootPath, preview.path)
        : undefined;
  const openPreviewMenu = (button: HTMLButtonElement): void => {
    if (!preview || previewPath === undefined) return;
    if (menu?.trigger === button) {
      setMenu(undefined);
      return;
    }
    props.onMenuOpen?.();
    setMenu({
      ref: preview,
      name:
        preview.root === "host"
          ? folderName(preview.path)
          : baseName(preview.path),
      absolutePath: previewPath,
      relativePath: preview.root === "host" ? undefined : preview.path,
      anchor: anchorBelow(button),
      trigger: button,
      generation,
    });
  };
  const viewerLayout = {
    narrow: view === "preview",
    treeOpen: ready && view === "both" ? treeShown : undefined,
    onToggleTree: (): void => {
      onChange({ ...state, treeOpen: !treeShown });
    },
    onBack: (): void => {
      backToTree.current = true;
      leftVisual.current = stage.shown?.id;
      onChange({ ...state, narrowView: "tree" });
    },
  };
  const { shown: running, failed } = stage;
  const covered =
    !source && (running !== undefined || stage.next !== undefined);
  // Only what ran can be saved, and only while it is still the file.
  const saveVisual =
    running && running.text === visualText
      ? (): void => {
          setUnsaved(undefined);
          downloadVisual(running.text, baseName(running.path)).catch(() => {
            setUnsaved(running.id);
          });
        }
      : undefined;
  const toggleSource = (): void => {
    if (!source) {
      setSourceOf(visual);
      return;
    }
    setSourceOf(undefined);
    if (visual.line !== undefined)
      onChange({ ...state, preview: { ...visual, line: undefined } });
  };
  const previous = (reason: string): string =>
    running ? `${t("panel.visualPrevious")} · ${reason}` : reason;
  const note =
    !behindTree && saveVisual && unsaved === running?.id
      ? { text: t("panel.downloadError"), onRetry: saveVisual }
      : stageHidden
        ? undefined
        : failed
          ? {
              text: previous(failed.reason),
              onRetry: stage.retry,
            }
          : visual && covered && visualState?.error === "failed"
            ? {
                text: previous(t("panel.fileError")),
                onRetry: (): void => {
                  store.loadPreview(visual.root, visual.path);
                },
              }
            : undefined;
  const viewer = outside ? (
    <OutsideViewer {...viewerLayout} outside={outside} />
  ) : preview ? (
    <FileViewer
      {...viewerLayout}
      key={`${preview.root}:${preview.workspace ?? ""}:${preview.path}`}
      store={store}
      preview={preview}
      rootPath={previewRootPath}
      entry={previewEntry}
      fileManager={fileManager}
      onClose={() => {
        onChange({ ...state, preview: undefined, narrowView: "tree" });
      }}
      onOpenFile={(ref) => {
        onChange(withOpenedFile(state, ref));
      }}
      onDownload={props.onDownload}
      menuOpen={menu?.ref === preview && menu.generation === generation}
      menuTrigger={previewMenuTrigger}
      onMenu={previewPath === undefined ? undefined : openPreviewMenu}
      quiet={
        preparing ||
        (running?.unasked === true && leftVisual.current !== running.id)
      }
      visual={
        visual && {
          source,
          covered,
          // Nothing but the source is left of a Visual that did not run.
          onToggle:
            visualText !== undefined && (source || running || !failed)
              ? toggleSource
              : undefined,
          onDownload: saveVisual,
        }
      }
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
      {view !== "tree" || behindTree ? (
        <div
          className={`ohb-files-preview-column${Preview && stageShown ? " has-visual" : ""}${behindTree ? " is-behind" : ""}`}
          inert={behindTree}
        >
          {viewer}
          {Preview && stageShown ? (
            <VisualStage
              Preview={Preview}
              stage={stage}
              hidden={stageHidden}
              note={note}
            />
          ) : null}
        </div>
      ) : null}
      {view === "both" && treeShown ? (
        <div
          className="ohb-files-divider"
          role="separator"
          aria-label={t("panel.resizeTree")}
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
      {menu && menu.generation === generation ? (
        <FileMenu
          anchor={menu.anchor}
          triggerRef={
            menu.trigger === previewMenuTrigger.current
              ? previewMenuTrigger
              : undefined
          }
          name={menu.name}
          absolutePath={menu.absolutePath}
          relativePath={menu.relativePath}
          targets={props.targets}
          onOpenIn={(target, label) => {
            props.onOpenIn?.(
              {
                root: menu.ref.root,
                path: menu.ref.path,
                ...(menu.ref.workspace === undefined
                  ? {}
                  : { workspace: menu.ref.workspace }),
              },
              target,
              label,
            );
          }}
          onCopy={(text) => {
            props.onCopy?.(text);
          }}
          onClose={(restoreFocus) => {
            setMenu(undefined);
            if (restoreFocus) menu.trigger?.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </div>
  );
}
