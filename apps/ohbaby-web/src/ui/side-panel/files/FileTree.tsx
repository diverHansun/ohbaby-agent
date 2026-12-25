import { t, getLocale, useI18n } from "../../../i18n/index.js";
import {
  ArrowUpRight,
  ChevronRight,
  Folder,
  FolderOpen,
  Link2Off,
} from "lucide-react";
import type { DirectoryEntry, FileRoot } from "ohbaby-sdk";
import { FILE_LIST_MAX_ENTRIES } from "ohbaby-sdk";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  useEffect,
  useRef,
  useState,
} from "react";
import { type MenuAnchor, anchorBelow } from "../../shared/Menu.js";
import { Spinner } from "../../shared/Spinner.js";
import { useDelayed } from "../../shared/use-delayed.js";
import { fileIcon } from "./file-format.js";
import { parentDir } from "./file-paths.js";
import type { DirectoryState, FilesStore } from "./files-store.js";

/** Never shown, like VS Code's default excludes (04 §2.1). */
const HIDDEN_NAMES = new Set([".git", ".DS_Store"]);

/** A folder, or a link to one inside the root (06 §6.2). */
export function isDirectoryEntry(entry: DirectoryEntry): boolean {
  return (
    entry.kind === "directory" ||
    (entry.kind === "symlink" && entry.symlinkTargetKind === "directory")
  );
}

/** A link the daemon will not follow: shown dimmed, previewed as a note. */
export function isDeadLink(entry: DirectoryEntry): boolean {
  return (
    entry.kind === "symlink" &&
    (entry.symlinkTargetKind === "outside" ||
      entry.symlinkTargetKind === "broken")
  );
}

/** Folders first; the daemon sorts links to folders among the files. */
function ordered(entries: readonly DirectoryEntry[]): DirectoryEntry[] {
  const visible = entries.filter((entry) => !HIDDEN_NAMES.has(entry.name));
  return [
    ...visible.filter(isDirectoryEntry),
    ...visible.filter((entry) => !isDirectoryEntry(entry)),
  ];
}

type Note = "denied" | "failed" | "truncated";

type Row =
  | {
      readonly type: "entry";
      readonly entry: DirectoryEntry;
      readonly depth: number;
      readonly folder: boolean;
      readonly open: boolean;
      /** The folder's own listing state while it is open. */
      readonly state?: DirectoryState;
    }
  | {
      readonly type: "note";
      readonly key: string;
      readonly depth: number;
      readonly dir: string;
      readonly note: Note;
    };

function collectRows(
  store: FilesStore,
  root: FileRoot,
  workspace: string | undefined,
  open: ReadonlySet<string>,
  dir: string,
  depth: number,
  rows: Row[],
): void {
  const state = store.directory(root, dir, workspace);
  for (const entry of ordered(state?.listing?.entries ?? [])) {
    // Remote listings omit symlink target types. The open link's own
    // successful listing remains authoritative across a parent refresh.
    const folder =
      isDirectoryEntry(entry) ||
      (store.remote &&
        entry.kind === "symlink" &&
        open.has(entry.path) &&
        !!store.directory(root, entry.path, workspace)?.listing);
    const expanded = folder && open.has(entry.path);
    rows.push({
      type: "entry",
      entry,
      depth,
      folder,
      open: expanded,
      state: expanded
        ? store.directory(root, entry.path, workspace)
        : undefined,
    });
    if (expanded)
      collectRows(store, root, workspace, open, entry.path, depth + 1, rows);
  }
  // A folder with nothing to show says why in its own place (04 §3 item 3).
  if (state?.error === "denied" || state?.error === "failed")
    if (dir !== "" || state.listing)
      rows.push({
        type: "note",
        key: `error:${dir}`,
        depth,
        dir,
        note: state.error,
      });
  if (state?.listing?.truncated)
    rows.push({
      type: "note",
      key: `truncated:${dir}`,
      depth,
      dir,
      note: "truncated",
    });
}

const INDENT = 12;
const BASE_INDENT = 8;

function noteText(note: Note, fileManager: string | undefined): string {
  if (note === "denied") return t("panel.folderDenied");
  if (note === "failed") return t("panel.folderError");
  const first = t("panel.first", {
    count: FILE_LIST_MAX_ENTRIES.toLocaleString(getLocale()),
  });
  return fileManager
    ? t("panel.seeAll", { first, manager: fileManager })
    : first;
}

function EntryRow(props: {
  readonly row: Extract<Row, { type: "entry" }>;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly rowRef: (element: HTMLDivElement | null) => void;
  readonly onActivate: () => void;
  readonly onFocus: () => void;
  readonly onMenu?: (anchor: MenuAnchor) => void;
}): ReactElement {
  const { t } = useI18n();
  const { entry, folder, open, depth } = props.row;
  const waiting = useDelayed(
    open && props.row.state?.loading === true && !props.row.state.listing,
    300,
  );
  const dead = isDeadLink(entry);
  const Icon = folder ? (open ? FolderOpen : Folder) : fileIcon(entry.name);
  const hint =
    entry.symlinkTargetKind === "outside"
      ? t("panel.outside")
      : entry.symlinkTargetKind === "broken"
        ? t("panel.broken")
        : undefined;
  return (
    <div
      ref={props.rowRef}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={folder ? open : undefined}
      aria-selected={
        folder ? (props.selected ? true : undefined) : props.selected
      }
      tabIndex={props.tabbable ? 0 : -1}
      data-path={entry.path}
      className={`ohb-tree-row${props.selected ? " is-selected" : ""}${dead ? " is-dead" : ""}`}
      style={{ paddingLeft: BASE_INDENT + depth * INDENT }}
      title={hint ? `${entry.name} — ${hint}` : entry.name}
      onClick={props.onActivate}
      onFocus={props.onFocus}
      onContextMenu={
        props.onMenu
          ? (event): void => {
              event.preventDefault();
              props.onMenu?.({
                x: event.clientX,
                y: event.clientY,
                aboveY: event.clientY,
                alignRight: false,
              });
            }
          : undefined
      }
    >
      <span className="ohb-tree-twisty" aria-hidden="true">
        {waiting ? (
          <Spinner size={11} />
        ) : folder ? (
          <ChevronRight size={14} className={open ? "is-open" : undefined} />
        ) : null}
      </span>
      <Icon className="ohb-tree-icon" aria-hidden="true" size={15} />
      <span className="ohb-tree-name">{entry.name}</span>
      {hint ? (
        <span className="ohb-tree-hint" aria-label={hint}>
          {entry.symlinkTargetKind === "broken" ? (
            <Link2Off aria-hidden="true" size={12} />
          ) : (
            <ArrowUpRight aria-hidden="true" size={12} />
          )}
        </span>
      ) : null}
    </div>
  );
}

/** Faint placeholder rows for a first load that takes longer than 300 ms. */
function Skeleton(): ReactElement {
  return (
    <div className="ohb-tree-skeleton" aria-hidden="true">
      {[62, 48, 74, 40, 56, 66].map((width, index) => (
        <span key={index} style={{ width: `${String(width)}%` }} />
      ))}
    </div>
  );
}

/** A message in the middle of the tree area, with optional text buttons. */
export function TreeMessage(props: {
  readonly title: string;
  readonly detail?: string;
  readonly actions?: readonly {
    readonly label: string;
    readonly onClick: () => void;
  }[];
}): ReactElement {
  return (
    <div className="ohb-tree-message">
      <p className="ohb-tree-message-title">{props.title}</p>
      {props.detail ? <p>{props.detail}</p> : null}
      {props.actions && props.actions.length > 0 ? (
        <div className="ohb-tree-message-actions">
          {props.actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className="ohb-text-button"
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One root as a VS Code style tree (03 §1, 04 §1): dense rows, folders first,
 * a roving focus and the WAI-ARIA tree keys. Rows are flat siblings with
 * `aria-level`, so arrow keys walk the same list the screen shows.
 */
export function FileTree(props: {
  readonly store: FilesStore;
  readonly root: FileRoot;
  /** The selected folder shown when `root` is workspace. */
  readonly workspace?: string;
  readonly expanded: readonly string[];
  /** The previewed file when it belongs to this root. */
  readonly selectedPath?: string;
  /** A folder revealed via directory fallback from a chat link. */
  readonly selectedFolderPath?: string;
  /** Finder / Explorer / File Manager while “Open in” is available. */
  readonly fileManager?: string;
  readonly onToggle: (dir: string, open: boolean) => void;
  readonly onOpen: (entry: DirectoryEntry) => void;
  readonly onMenu?: (entry: DirectoryEntry, anchor: MenuAnchor) => void;
  /** Shown with the missing-project message. */
  readonly onShowSession: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { store, root, workspace } = props;
  const open = new Set(props.expanded);
  const rows: Row[] = [];
  collectRows(store, root, workspace, open, "", 0, rows);
  const rootState = store.directory(root, "", workspace);
  const firstLoad = useDelayed(
    rootState?.listing === undefined && !rootState?.error,
    300,
  );
  const [focused, setFocused] = useState<string>();
  const rowElements = useRef(new Map<string, HTMLDivElement>());

  const selectedEntryPath = props.selectedPath ?? props.selectedFolderPath;
  const scrolledFolder = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!props.selectedFolderPath) {
      scrolledFolder.current = undefined;
      return;
    }
    if (scrolledFolder.current === props.selectedFolderPath) return;
    const element = rowElements.current.get(props.selectedFolderPath);
    if (!element) return;
    scrolledFolder.current = props.selectedFolderPath;
    if (typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "nearest" });
    }
  }, [props.selectedFolderPath, rows.length]);

  const entries = rows.filter(
    (row): row is Extract<Row, { type: "entry" }> => row.type === "entry",
  );
  const tabbable =
    entries.find((row) => row.entry.path === focused)?.entry.path ??
    entries.find((row) => row.entry.path === selectedEntryPath)?.entry.path ??
    entries.at(0)?.entry.path;

  if (rootState?.error === "missing-root")
    return (
      <TreeMessage
        title={t("panel.projectMissing")}
        actions={[
          {
            label: t("common.retry"),
            onClick: (): void => {
              store.retryRoot(root, workspace);
            },
          },
          ...(store.rootSessionId === "draft"
            ? []
            : [
                { label: t("panel.showSession"), onClick: props.onShowSession },
              ]),
        ]}
      />
    );
  if (!rootState?.listing) {
    if (rootState?.error === "unsupported")
      return <TreeMessage title={t("panel.sessionFilesUnavailable")} />;
    if (rootState?.error === "denied")
      return <TreeMessage title={t("panel.folderDenied")} />;
    if (rootState?.error === "failed")
      return (
        <TreeMessage
          title={t("panel.folderError")}
          actions={[
            {
              label: t("common.retry"),
              onClick: (): void => {
                store.loadDirectory(root, "", { workspace });
              },
            },
          ]}
        />
      );
    return firstLoad ? <Skeleton /> : <div className="ohb-tree" />;
  }
  if (rows.length === 0)
    return root === "session" ? (
      <TreeMessage title={t("panel.noFiles")} detail={t("panel.agentFiles")} />
    ) : (
      <TreeMessage title={t("workspace.empty")} />
    );

  const activate = (row: Extract<Row, { type: "entry" }>): void => {
    setFocused(row.entry.path);
    if (row.folder) props.onToggle(row.entry.path, !row.open);
    else props.onOpen(row.entry);
  };

  const moveTo = (path: string | undefined): void => {
    if (path === undefined) return;
    setFocused(path);
    const element = rowElements.current.get(path);
    element?.focus({ preventScroll: true });
    if (typeof element?.scrollIntoView === "function")
      element.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const index = entries.findIndex((row) => row.entry.path === tabbable);
    const row = entries.at(index);
    if (!row || index < 0) return;
    const key = event.key;
    if ((key === "F10" && event.shiftKey) || key === "ContextMenu") {
      const element = rowElements.current.get(row.entry.path);
      if (!props.onMenu || !element) return;
      event.preventDefault();
      props.onMenu(row.entry, anchorBelow(element));
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let handled = true;
    if (key === "ArrowDown") moveTo(entries.at(index + 1)?.entry.path);
    else if (key === "ArrowUp") {
      if (index > 0) moveTo(entries.at(index - 1)?.entry.path);
    } else if (key === "Home") moveTo(entries.at(0)?.entry.path);
    else if (key === "End") moveTo(entries.at(-1)?.entry.path);
    else if (key === "ArrowRight") {
      if (row.folder && !row.open) props.onToggle(row.entry.path, true);
      else if (row.folder) {
        const child = entries.at(index + 1);
        if (child && child.depth > row.depth) moveTo(child.entry.path);
      }
    } else if (key === "ArrowLeft") {
      if (row.folder && row.open) props.onToggle(row.entry.path, false);
      else {
        const parent = parentDir(row.entry.path);
        if (parent !== "") moveTo(parent);
      }
    } else if (key === "Enter" || key === " ") activate(row);
    else handled = false;
    if (handled) event.preventDefault();
  };

  return (
    <div
      className="ohb-tree"
      role="tree"
      aria-label={t("panel.files")}
      onKeyDown={onKeyDown}
    >
      {rows.map((row) =>
        row.type === "note" ? (
          <div
            key={row.key}
            className={`ohb-tree-note${row.note === "truncated" ? " is-quiet" : ""}`}
            style={{ paddingLeft: BASE_INDENT + row.depth * INDENT + 20 }}
            role="none"
          >
            <span>{noteText(row.note, props.fileManager)}</span>
            {row.note === "failed" ? (
              <button
                type="button"
                className="ohb-text-button"
                onClick={() => {
                  store.loadDirectory(root, row.dir, { workspace });
                }}
              >
                {t("common.retry")}
              </button>
            ) : null}
          </div>
        ) : (
          <EntryRow
            key={row.entry.path}
            row={row}
            selected={
              row.folder
                ? row.entry.path === props.selectedFolderPath
                : row.entry.path === props.selectedPath
            }
            tabbable={row.entry.path === tabbable}
            rowRef={(element) => {
              if (element) rowElements.current.set(row.entry.path, element);
              else rowElements.current.delete(row.entry.path);
            }}
            onActivate={() => {
              activate(row);
            }}
            onFocus={() => {
              setFocused(row.entry.path);
            }}
            onMenu={
              props.onMenu
                ? (anchor): void => {
                    props.onMenu?.(row.entry, anchor);
                  }
                : undefined
            }
          />
        ),
      )}
    </div>
  );
}
