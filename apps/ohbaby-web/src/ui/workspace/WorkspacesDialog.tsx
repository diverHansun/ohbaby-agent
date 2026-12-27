import { useI18n } from "../../i18n/index.js";
import { Folder, FolderPlus, Plus, Search, X } from "lucide-react";
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { WorkspaceSaveResult } from "../../runtime/session-workspaces.js";
import { sameSelection } from "../../store/draft.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { readableError } from "../shared/error-text.js";
import { menuItemMatches } from "../shared/Menu.js";
import { isPhoneViewport } from "../shared/viewport.js";
import { IconButton } from "../shared/IconButton.js";
import {
  type DirectoryPickerApi,
  DirectoryPickerDialog,
} from "./directory-picker/DirectoryPickerDialog.js";
import {
  distinctWorkspaceLabels,
  parentDirectory,
} from "./workspace-labels.js";

/** Rows keep their places while the primary moves between them. */
interface Edit {
  readonly folders: readonly string[];
  readonly primary: string | null;
}

function toEdit(selection: UiWorkspaceSelection): Edit {
  const primary = selection.workspaceDirectory;
  return {
    primary,
    folders:
      primary === null
        ? []
        : [primary, ...selection.additionalWorkspaceDirectories],
  };
}

function toSelection(edit: Edit): UiWorkspaceSelection {
  return {
    workspaceDirectory: edit.primary,
    additionalWorkspaceDirectories: edit.folders.filter(
      (folder) => folder !== edit.primary,
    ),
  };
}

/**
 * Edits a chat's folders: one primary workspace and any number of others.
 * Nothing applies until Save. When the saved selection changes underneath
 * (another page saved), the edits are dropped for the new list, which must
 * be edited again before it can be saved.
 */
export function WorkspacesDialog(props: {
  /** The saved folders; a new identity means they changed. */
  readonly selection: UiWorkspaceSelection;
  readonly recentFolders: readonly string[];
  readonly unavailable: readonly string[];
  readonly directoryPicker: DirectoryPickerApi;
  /**
   * Folders on an SSH device: every added one is confirmed there first, and
   * the chat keeps at least one. Replaces the local folder picker.
   */
  readonly remotePicker?: (picker: {
    readonly startDirectory?: string;
    readonly onClose: () => void;
    readonly onSelect: (directory: string) => Promise<void>;
  }) => ReactNode;
  readonly onSave: (
    selection: UiWorkspaceSelection,
  ) => Promise<WorkspaceSaveResult>;
  readonly onClose: () => void;
}): ReactElement {
  const { t } = useI18n();
  const { selection, onSave, onClose } = props;
  const [edit, setEdit] = useState(() => toEdit(selection));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState<
    { readonly startDirectory?: string } | undefined
  >();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    if (!isPhoneViewport()) searchRef.current?.focus();
    return (): void => {
      mounted.current = false;
    };
  }, []);

  // The selection the rows started from. While a save waits, its result
  // decides whether a change was this page's own or another's.
  const base = useRef(selection);
  useLayoutEffect(() => {
    if (saving || sameSelection(base.current, selection)) return;
    base.current = selection;
    setEdit(toEdit(selection));
    setQuery("");
    setError(t("workspace.changed"));
  }, [selection, saving]);

  const change = (next: Edit): void => {
    setEdit(next);
    setQuery("");
    setError(null);
    // The control just used may be gone; keep the keyboard in the dialog.
    addRef.current?.focus({ preventScroll: true });
  };
  const closePicker = useCallback((): void => {
    setPicking(undefined);
    addRef.current?.focus({ preventScroll: true });
  }, []);
  const addFolder = useCallback(
    (directory: string): Promise<void> => {
      setEdit((current) =>
        current.folders.includes(directory)
          ? current
          : {
              folders: [...current.folders, directory],
              primary: current.primary ?? directory,
            },
      );
      setError(null);
      setQuery("");
      closePicker();
      return Promise.resolve();
    },
    [closePicker],
  );

  const dirty = !sameSelection(toSelection(edit), selection);
  const save = async (): Promise<void> => {
    if (saving || !dirty) return;
    setSaving(true);
    setError(null);
    const result = await onSave(toSelection(edit));
    if (!mounted.current) return;
    if (result.status === "saved") {
      onClose();
      return;
    }
    if (result.status === "changed") {
      base.current = result.selection;
      setEdit(toEdit(result.selection));
      setQuery("");
      setError(t("workspace.changed"));
    } else
      setError(
        readableError(
          result.error instanceof Error
            ? result.error.message
            : String(result.error),
        ),
      );
    setSaving(false);
  };

  const searching = query.trim() !== "";
  const matches = (folder: string): boolean => menuItemMatches(folder, query);
  const selected = edit.folders.filter(matches);
  const results = searching
    ? props.recentFolders.filter(
        (folder) => !edit.folders.includes(folder) && matches(folder),
      )
    : [];
  const labels = distinctWorkspaceLabels([...edit.folders, ...results]);
  return (
    <>
      <ConfirmDialog
        form
        wide
        title={t("workspace.dialog")}
        confirmLabel={t("common.save")}
        confirmDisabled={!dirty}
        busy={saving}
        error={error}
        onConfirm={() => void save()}
        onCancel={onClose}
      >
        <p>{t("workspace.scope")}</p>
        <div className="ohb-workspaces-toolbar">
          <label className="ohb-workspaces-search">
            <Search aria-hidden="true" size={14} />
            <input
              ref={searchRef}
              type="search"
              aria-label={t("workspace.search")}
              placeholder={`${t("workspace.search")}…`}
              disabled={saving}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </label>
          <button
            ref={addRef}
            type="button"
            className="ohb-workspaces-add"
            disabled={saving}
            onClick={() => {
              setPicking(
                edit.primary === null
                  ? {}
                  : { startDirectory: parentDirectory(edit.primary) },
              );
            }}
          >
            <FolderPlus aria-hidden="true" size={15} />
            <span>{t("sidebar.folder")}</span>
          </button>
        </div>
        {selected.length + results.length > 0 ? (
          <ul
            className="ohb-workspaces-list"
            aria-label={t("sidebar.workspaces")}
          >
            {selected.map((folder) => {
              const label = labels.get(folder) ?? folder;
              const primary = folder === edit.primary;
              const unavailable = props.unavailable.includes(folder);
              return (
                <li key={folder} className="ohb-workspaces-row" title={folder}>
                  <Folder aria-hidden="true" size={15} />
                  <span className="ohb-workspaces-name">{label}</span>
                  {unavailable ? (
                    <small>{t("sidebar.unavailable")}</small>
                  ) : null}
                  <span className="ohb-workspaces-spacer" />
                  {primary ? (
                    <span className="ohb-workspaces-primary">
                      {t("workspace.primary")}
                    </span>
                  ) : unavailable ? null : (
                    <button
                      type="button"
                      className="ohb-workspaces-make-primary"
                      aria-label={t("workspace.makePrimaryLabel", {
                        name: label,
                      })}
                      disabled={saving}
                      onClick={() => {
                        change({ ...edit, primary: folder });
                      }}
                    >
                      {t("workspace.makePrimary")}
                    </button>
                  )}
                  {primary &&
                  (edit.folders.length > 1 || props.remotePicker) ? null : (
                    <IconButton
                      label={t("workspace.remove", { name: label })}
                      title={t("common.remove")}
                      disabled={saving}
                      onClick={() => {
                        change({
                          folders: edit.folders.filter(
                            (item) => item !== folder,
                          ),
                          primary: primary ? null : edit.primary,
                        });
                      }}
                    >
                      <X aria-hidden="true" size={14} />
                    </IconButton>
                  )}
                </li>
              );
            })}
            {results.map((folder) => (
              <li key={folder}>
                <button
                  type="button"
                  className="ohb-workspaces-row ohb-workspaces-result"
                  title={folder}
                  aria-label={t("workspace.add", {
                    name: labels.get(folder) ?? folder,
                  })}
                  disabled={saving}
                  onClick={() => {
                    if (props.remotePicker)
                      setPicking({ startDirectory: folder });
                    else void addFolder(folder);
                  }}
                >
                  <Folder aria-hidden="true" size={15} />
                  <span className="ohb-workspaces-name">
                    {labels.get(folder) ?? folder}
                  </span>
                  <Plus aria-hidden="true" size={14} />
                </button>
              </li>
            ))}
          </ul>
        ) : searching ? (
          <p role="status">{t("workspace.noMatches")}</p>
        ) : null}
      </ConfirmDialog>
      {picking && props.remotePicker
        ? props.remotePicker({
            ...picking,
            onClose: closePicker,
            onSelect: addFolder,
          })
        : null}
      {picking && !props.remotePicker
        ? createPortal(
            <DirectoryPickerDialog
              stacked
              directoryPicker={props.directoryPicker}
              startDirectory={picking.startDirectory}
              onClose={closePicker}
              onSelect={addFolder}
            />,
            document.body,
          )
        : null}
    </>
  );
}
