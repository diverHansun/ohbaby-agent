import {
  FILE_ERROR_CODES,
  type FileRef,
  type FileRoot,
  type UiBackendClient,
} from "ohbaby-sdk";
import {
  createContext,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { isDaemonRequestError } from "../../../api/daemon/http.js";
import {
  FileBindingChangedError,
  type SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { downloadBlob } from "../../shared/download-file.js";
import type { SidePanelControls } from "../use-side-panel.js";
import { refKey } from "./file-paths.js";
import { FilesStore } from "./files-store.js";
import {
  type FilesTabState,
  shownRoot,
  watchTargets,
  withOpenedFile,
  withoutProject,
} from "./files-tab.js";

/** Switching back to the window re-reads at most this often (06 §2.3 item 3). */
const REFOCUS_COOLDOWN_MS = 2000;

/**
 * `openFile(ref)` (06 §4): the one way for the rest of the app, such as a
 * path in the chat, to show a file. Absent while no chat is open.
 */
export const FileOpener = createContext<((ref: FileRef) => void) | undefined>(
  undefined,
);

/**
 * What a failed download says (06 §3). A moved binding or project says
 * nothing: the user picks the file again in the new view.
 */
export function downloadErrorText(
  error: unknown,
  fileManager: string | undefined,
): string | undefined {
  if (error instanceof FileBindingChangedError) return undefined;
  if (error instanceof DOMException && error.name === "AbortError")
    return undefined;
  if (!isDaemonRequestError(error)) return "Couldn't download this file.";
  switch (error.code) {
    case FILE_ERROR_CODES.FILE_SCOPE_CHANGED:
    case FILE_ERROR_CODES.WORKSPACE_NOT_BOUND:
    case "SESSION_SCOPE_CHANGED":
    case "PERMISSION_SCOPE_CHANGED":
      return undefined;
    case FILE_ERROR_CODES.DOWNLOAD_TOO_LARGE:
      return fileManager
        ? `This file is larger than 200 MB. Open it in ${fileManager} instead.`
        : "This file is larger than 200 MB.";
    case FILE_ERROR_CODES.FILE_NOT_FOUND:
      return "This file was moved or deleted.";
    case FILE_ERROR_CODES.FILE_ACCESS_DENIED:
      return "You don't have permission to read this file.";
    default:
      return "Couldn't download this file.";
  }
}

const NO_SUBSCRIPTION = (): (() => void) => () => undefined;
const NO_VERSION = (): number => 0;

/**
 * The Files pages' shared cache and watch list, kept by the always-mounted
 * shell (06 §2.2): the side panel shows only the selected tab and unmounts
 * when collapsed, so neither can own them.
 */
export function useFilesPanel(input: {
  readonly api: SessionFilesApi;
  readonly client: UiBackendClient | null;
  readonly rootSessionId: string | undefined;
  readonly panel: SidePanelControls;
  /** Finder / Explorer / File Manager while “Open in” is available. */
  readonly fileManager?: string;
  readonly onError: (message: string) => void;
}): {
  readonly store: FilesStore | undefined;
  readonly openFile: (ref: FileRef) => void;
  readonly download: (ref: {
    readonly root: FileRoot;
    readonly path: string;
  }) => void;
} {
  const { api, client, rootSessionId, panel, fileManager, onError } = input;
  const { updateTabs, revealPage } = panel;
  const [store, setStore] = useState<FilesStore>();

  // One store per connection and chat; the old one aborts everything it had.
  useEffect(() => {
    if (!client || !rootSessionId) return;
    const next = new FilesStore(api, client, rootSessionId);
    const stopReset = next.onReset(() => {
      // Tabs with nothing of the project keep their identity (no re-render).
      updateTabs("files", (state: FilesTabState) =>
        state.preview?.root === "workspace" || state.expandedByRoot?.workspace
          ? withoutProject(state)
          : state,
      );
    });
    setStore(next);
    return (): void => {
      stopReset();
      next.dispose();
      setStore((current) => (current === next ? undefined : current));
    };
  }, [api, client, rootSessionId, updateTabs]);

  useSyncExternalStore(
    store?.subscribe ?? NO_SUBSCRIPTION,
    store?.getVersion ?? NO_VERSION,
  );
  const directory = store?.scope.workspaceDirectory;
  const bound = directory !== undefined && directory !== null;

  // Only the selected Files tab of an open panel is watched; anything else
  // releases the server's watchers (06 §2.2 item 2).
  const { open, tabs, activeTabId } = panel.state;
  const active = open ? tabs.find((tab) => tab.id === activeTabId) : undefined;
  const watched = active?.kind === "files" ? active.state : undefined;
  useEffect(() => {
    if (!store) return;
    store.setWatches(
      watched ? watchTargets(watched, shownRoot(watched, bound)) : [],
    );
  }, [store, watched, bound]);

  // Previews of every Files tab stay cached so switching tabs shows them at once.
  const retainedKey = tabs
    .flatMap((tab) =>
      tab.kind === "files" && tab.state.preview
        ? [refKey(tab.state.preview.root, tab.state.preview.path)]
        : [],
    )
    .join("\n");
  useEffect(() => {
    store?.retainPreviews(retainedKey === "" ? [] : retainedKey.split("\n"));
  }, [store, retainedKey]);

  // Switching back to the window catches changes a network drive never reported.
  useEffect(() => {
    if (!store) return;
    let last = 0;
    const refresh = (): void => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - last < REFOCUS_COOLDOWN_MS) return;
      last = now;
      store.refreshVisible();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return (): void => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [store]);

  const openFile = useCallback(
    (ref: FileRef): void => {
      if (ref.sessionId !== rootSessionId) return;
      const target =
        watched ??
        tabs.find(
          (tab): tab is Extract<typeof tab, { kind: "files" }> =>
            tab.kind === "files",
        )?.state;
      revealPage("files", withOpenedFile(target ?? {}, ref));
    },
    [rootSessionId, watched, tabs, revealPage],
  );

  // The whole file arrives before the save starts, so a move mid-way saves nothing.
  const download = useCallback(
    (ref: { readonly root: FileRoot; readonly path: string }): void => {
      const generation = store?.scope.fileGeneration;
      if (!store || !rootSessionId || generation === undefined) return;
      api
        .download({
          rootSessionId,
          fileGeneration: generation,
          root: ref.root,
          path: ref.path,
        })
        .then(
          (file) => {
            if (store.scope.fileGeneration === file.fileGeneration)
              downloadBlob(file.blob, file.filename);
          },
          (error: unknown) => {
            if (
              isDaemonRequestError(error) &&
              (error.code === FILE_ERROR_CODES.FILE_SCOPE_CHANGED ||
                error.code === FILE_ERROR_CODES.WORKSPACE_NOT_BOUND)
            )
              store.refreshScope();
            const text = downloadErrorText(error, fileManager);
            if (text) onError(text);
          },
        );
    },
    [api, store, rootSessionId, fileManager, onError],
  );

  return { store, openFile, download };
}
