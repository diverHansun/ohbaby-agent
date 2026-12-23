import { useI18n } from "../../../i18n/index.js";
import { ChevronLeft, ChevronRight, Folder, FolderOpen, X } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DirectoryPickerListResponse,
  DirectoryPickerRootsResponse,
} from "../../../api/daemon/wire.js";
import { trapTab } from "../../shared/focus-trap.js";

export interface DirectoryPickerApi {
  getDirectoryPickerRoots(): Promise<DirectoryPickerRootsResponse>;
  listDirectoryPicker(directory: string): Promise<DirectoryPickerListResponse>;
}

type PendingRequest =
  | { readonly kind: "directory"; readonly directory: string }
  | { readonly kind: "roots" }
  | undefined;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextBreadcrumbs(
  breadcrumbs: readonly DirectoryPickerListResponse[],
  listing: DirectoryPickerListResponse,
): readonly DirectoryPickerListResponse[] {
  const currentIndex = breadcrumbs.findIndex(
    (item) => item.directory === listing.directory,
  );
  if (currentIndex >= 0) {
    return breadcrumbs.slice(0, currentIndex + 1);
  }
  const parentIndex = breadcrumbs.findIndex(
    (item) => item.directory === listing.parent,
  );
  return parentIndex >= 0
    ? [...breadcrumbs.slice(0, parentIndex + 1), listing]
    : [listing];
}

function breadcrumbLabel(listing: DirectoryPickerListResponse): string {
  if (listing.parent === null) {
    return listing.directory;
  }
  const segment = listing.directory
    .slice(listing.parent.length)
    .replace(/^[/\\]+/u, "");
  return segment.length > 0 ? segment : listing.directory;
}

export function DirectoryPickerDialog(props: {
  readonly directoryPicker: DirectoryPickerApi;
  /** Folder to open first; Locations when absent or unreadable. */
  readonly startDirectory?: string;
  /** Opened over another dialog. */
  readonly stacked?: boolean;
  readonly onClose: () => void;
  readonly onSelect: (directory: string) => Promise<void>;
}): ReactElement {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const requestVersion = useRef(0);
  const lastRequest = useRef<PendingRequest>(undefined);
  const selectingRef = useRef(false);
  const [breadcrumbs, setBreadcrumbs] = useState<
    readonly DirectoryPickerListResponse[]
  >([]);
  const [error, setError] = useState<string | null>(null);
  const [listing, setListing] = useState<DirectoryPickerListResponse>();
  const [loading, setLoading] = useState(false);
  const [roots, setRoots] = useState<DirectoryPickerRootsResponse["roots"]>([]);
  const [selecting, setSelecting] = useState(false);

  const loadRoots = useCallback(async (): Promise<void> => {
    const version = requestVersion.current + 1;
    requestVersion.current = version;
    lastRequest.current = { kind: "roots" };
    setBreadcrumbs([]);
    setError(null);
    setListing(undefined);
    setLoading(true);
    try {
      const response = await props.directoryPicker.getDirectoryPickerRoots();
      if (requestVersion.current === version) {
        setRoots(response.roots);
      }
    } catch (cause) {
      if (requestVersion.current === version) {
        setError(errorMessage(cause));
      }
    } finally {
      if (requestVersion.current === version) {
        setLoading(false);
      }
    }
  }, [props.directoryPicker]);

  const loadDirectory = useCallback(
    async (directory: string, orRoots = false): Promise<void> => {
      const version = requestVersion.current + 1;
      requestVersion.current = version;
      lastRequest.current = { directory, kind: "directory" };
      setError(null);
      setLoading(true);
      try {
        const response =
          await props.directoryPicker.listDirectoryPicker(directory);
        if (requestVersion.current === version) {
          setListing(response);
          setBreadcrumbs((current) => nextBreadcrumbs(current, response));
        }
      } catch (cause) {
        if (requestVersion.current === version) {
          if (orRoots) void loadRoots();
          else setError(errorMessage(cause));
        }
      } finally {
        if (requestVersion.current === version) {
          setLoading(false);
        }
      }
    },
    [props.directoryPicker, loadRoots],
  );
  const requestClose = useCallback((): void => {
    if (!selecting) {
      props.onClose();
    }
  }, [props.onClose, selecting]);

  // Where it opens is settled once; later changes never move the user.
  const startDirectory = useRef(props.startDirectory);
  useEffect(() => {
    if (startDirectory.current === undefined) void loadRoots();
    else void loadDirectory(startDirectory.current, true);
    return (): void => {
      requestVersion.current += 1;
    };
  }, [loadDirectory, loadRoots]);
  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);
  useEffect(() => {
    // On the window: opening a folder removes the button that had focus.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        requestClose();
      } else trapTab(event, dialogRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return (): void => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [requestClose]);

  const retry = useCallback((): void => {
    const request = lastRequest.current;
    if (request?.kind === "roots") {
      void loadRoots();
    } else if (request?.kind === "directory") {
      void loadDirectory(request.directory);
    }
  }, [loadDirectory, loadRoots]);
  const selectCurrentDirectory = useCallback(async (): Promise<void> => {
    if (!listing || selectingRef.current) {
      return;
    }
    selectingRef.current = true;
    setSelecting(true);
    try {
      await props.onSelect(listing.directory);
    } finally {
      selectingRef.current = false;
      setSelecting(false);
    }
  }, [listing, props]);

  return (
    <div
      className={`ohb-directory-picker-layer${props.stacked ? " is-stacked" : ""}`}
      onClick={requestClose}
      role="presentation"
    >
      <section
        ref={dialogRef}
        aria-label={t("workspace.open")}
        aria-modal="true"
        className="ohb-directory-picker-dialog"
        onClick={(event) => {
          event.stopPropagation();
        }}
        role="dialog"
      >
        <header className="ohb-directory-picker-header">
          <span>
            <FolderOpen size={16} />
          </span>
          <h2>{t("workspace.open")}</h2>
          <button
            aria-label={t("workspace.closePicker")}
            disabled={selecting}
            onClick={requestClose}
            ref={closeButtonRef}
            title={t("workspace.closePicker")}
            type="button"
          >
            <X size={16} />
          </button>
        </header>
        <div className="ohb-directory-picker-body">
          {error ? (
            <div className="ohb-directory-picker-error" role="alert">
              <p>{error}</p>
              <button disabled={loading} onClick={retry} type="button">
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {listing ? (
            <>
              <nav
                aria-label={t("workspace.breadcrumb")}
                className="ohb-directory-picker-breadcrumb"
              >
                <button
                  disabled={loading || selecting}
                  onClick={() => void loadRoots()}
                  type="button"
                >
                  {t("workspace.locations")}
                </button>
                {breadcrumbs.map((item) => (
                  <span key={item.directory}>
                    <ChevronRight size={14} />
                    <button
                      disabled={loading || selecting}
                      onClick={() => void loadDirectory(item.directory)}
                      type="button"
                    >
                      {breadcrumbLabel(item)}
                    </button>
                  </span>
                ))}
              </nav>
              {listing.parent ? (
                <button
                  className="ohb-directory-picker-back"
                  disabled={loading || selecting}
                  onClick={() => void loadDirectory(listing.parent ?? "")}
                  type="button"
                >
                  <ChevronLeft size={16} /> {t("common.back")}
                </button>
              ) : null}
              <DirectoryEntries
                disabled={loading || selecting}
                entries={listing.children}
                onOpen={(directory) => void loadDirectory(directory)}
              />
            </>
          ) : (
            <DirectoryRoots
              disabled={loading || selecting}
              onOpen={(directory) => void loadDirectory(directory)}
              roots={roots}
            />
          )}
          {loading ? (
            <p className="ohb-directory-picker-status">{t("common.loading")}</p>
          ) : null}
        </div>
        <footer className="ohb-directory-picker-actions">
          <button disabled={selecting} onClick={requestClose} type="button">
            {t("common.cancel")}
          </button>
          {listing ? (
            <button
              disabled={loading || selecting}
              onClick={() => void selectCurrentDirectory()}
              type="button"
            >
              {selecting ? t("workspace.opening") : t("workspace.chooseFolder")}
            </button>
          ) : null}
        </footer>
      </section>
    </div>
  );
}

function DirectoryRoots(props: {
  readonly disabled: boolean;
  readonly onOpen: (directory: string) => void;
  readonly roots: DirectoryPickerRootsResponse["roots"];
}): ReactElement {
  const { t } = useI18n();
  if (props.roots.length === 0 && !props.disabled) {
    return (
      <p className="ohb-directory-picker-status">
        {t("workspace.noLocations")}
      </p>
    );
  }
  return (
    <div className="ohb-directory-picker-list">
      {props.roots.map((root) => (
        <button
          disabled={props.disabled}
          key={root.directory}
          onClick={() => {
            props.onOpen(root.directory);
          }}
          type="button"
        >
          <Folder size={16} />
          <span>{root.name}</span>
          <ChevronRight size={16} />
        </button>
      ))}
    </div>
  );
}

function DirectoryEntries(props: {
  readonly disabled: boolean;
  readonly entries: DirectoryPickerListResponse["children"];
  readonly onOpen: (directory: string) => void;
}): ReactElement {
  const { t } = useI18n();
  if (props.entries.length === 0) {
    return (
      <p className="ohb-directory-picker-status">{t("workspace.empty")}</p>
    );
  }
  return (
    <div className="ohb-directory-picker-list">
      {props.entries.map((entry) => (
        <button
          disabled={props.disabled}
          key={entry.directory}
          onClick={() => {
            props.onOpen(entry.directory);
          }}
          type="button"
        >
          <Folder size={16} />
          <span>{entry.name}</span>
          <ChevronRight size={16} />
        </button>
      ))}
    </div>
  );
}
