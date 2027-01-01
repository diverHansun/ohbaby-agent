import { possibleVisualLink, sessionVisualTarget } from "./visual-links.js";
import { t } from "../../../i18n/index.js";
import {
  type ExternalOpenAppId,
  type ExternalOpenCapabilities,
  FILE_ERROR_CODES,
  type UiBackendClient,
} from "ohbaby-sdk";
import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isDaemonRequestError } from "../../../api/daemon/http.js";
import {
  FileBindingChangedError,
  type PreviewRoot,
  type SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import { writeClipboard } from "../../shared/clipboard.js";
import { downloadBlob } from "../../shared/download-file.js";
import type { MarkdownImageLoader } from "../../shared/markdown-images.js";
import type { SidePanelControls } from "../use-side-panel.js";
import {
  parseFileLinkTarget,
  resolveFileRefTarget,
} from "./file-ref-target.js";
import {
  type FilesScopeState,
  FilesStore,
  type PreviewRef,
} from "./files-store.js";
import {
  type FilesTabState,
  type OpenFileRef,
  shownPlace,
  watchTargets,
  withOpenedFile,
  withOpenedOutside,
  withoutProject,
  withPrimaryFolder,
} from "./files-tab.js";

/** Switching back to the window re-reads at most this often (06 §2.3 item 3). */
const REFOCUS_COOLDOWN_MS = 2000;
/** How long the list of external apps is trusted (06 §1). */
const OPEN_TARGETS_TTL_MS = 60_000;

const FILE_MANAGERS = {
  darwin: "Finder",
  win32: "Explorer",
  get linux() {
    return t("panel.fileManager");
  },
} as const;

/**
 * The file manager's name while “Open in” offers it. Named by platform, not
 * by `revealLabel`, which is a menu sentence like “Show in Finder” (06 §3).
 */
export function fileManagerName(
  targets: ExternalOpenCapabilities | undefined,
): string | undefined {
  return targets && targets.revealLabel !== null
    ? FILE_MANAGERS[targets.platform]
    : undefined;
}

/** A moved binding, project or permission scope: the new view takes over. */
function isQuiet(error: unknown): boolean {
  if (error instanceof FileBindingChangedError) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (!isDaemonRequestError(error)) return false;
  return (
    error.code === FILE_ERROR_CODES.FILE_SCOPE_CHANGED ||
    error.code === FILE_ERROR_CODES.WORKSPACE_NOT_BOUND ||
    error.code === "SESSION_SCOPE_CHANGED" ||
    error.code === "PERMISSION_SCOPE_CHANGED"
  );
}

/** The project moved or was unbound under this request. */
function scopeMoved(error: unknown): boolean {
  return (
    isDaemonRequestError(error) &&
    (error.code === FILE_ERROR_CODES.FILE_SCOPE_CHANGED ||
      error.code === FILE_ERROR_CODES.WORKSPACE_NOT_BOUND)
  );
}

export interface OpenFileRequest extends OpenFileRef {
  readonly sessionId: string;
}

/**
 * `openFile(ref)` (06 §4): the one way for the rest of the app, such as a
 * path in the chat, to show a file. Absent while no chat is open.
 */
export const FileOpener = createContext<
  ((ref: OpenFileRequest) => void) | undefined
>(undefined);

/** Chat-level actions bridged from the root session's Files store. */
export interface ChatFilesActions {
  readonly openTarget: (raw: string) => void;
  readonly loadImage?: MarkdownImageLoader;
}

export const ChatFilesContext = createContext<ChatFilesActions | undefined>(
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
  if (isQuiet(error)) return undefined;
  if (!isDaemonRequestError(error)) return t("panel.downloadError");
  switch (error.code) {
    case FILE_ERROR_CODES.DOWNLOAD_TOO_LARGE:
      return fileManager
        ? t("panel.tooLargeOpen", { manager: fileManager })
        : t("panel.tooLarge");
    case FILE_ERROR_CODES.FILE_NOT_FOUND:
      return t("panel.moved");
    case FILE_ERROR_CODES.FILE_ACCESS_DENIED:
      return t("panel.readDenied");
    default:
      return t("panel.downloadError");
  }
}

interface EntryRef {
  readonly root: PreviewRoot;
  readonly path: string;
  /** The selected folder of a `workspace` entry; absent is the primary one. */
  readonly workspace?: string;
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
  readonly remote?: boolean;
  readonly offline?: boolean;
  readonly foldersKey?: string;
  readonly onAccessError?: (code: string) => void;
  readonly onError: (message: string) => void;
}): {
  readonly store: FilesStore | undefined;
  readonly openFile: (ref: OpenFileRequest) => void;
  readonly openTarget: (raw: string) => void;
  readonly loadImage: MarkdownImageLoader;
  readonly download: (ref: EntryRef) => void;
  /** External apps this machine offers; absent hides “Open in”. */
  readonly targets: ExternalOpenCapabilities | undefined;
  /** Checks the external apps again once the cached answer is old. */
  readonly loadTargets: () => void;
  readonly openIn: (
    ref: EntryRef,
    target: ExternalOpenAppId,
    label: string,
  ) => void;
  readonly copy: (text: string) => void;
} {
  const { api, client, rootSessionId, panel, onError } = input;
  const { updateTabs, revealPage } = panel;
  const { remote, offline, foldersKey } = input;
  const accessError = useRef(input.onAccessError);
  accessError.current = input.onAccessError;
  const [store, setStore] = useState<FilesStore>();
  const [resetVersion, setResetVersion] = useState(0);
  const [targets, setTargets] = useState<ExternalOpenCapabilities>();
  const probe = useRef({ checkedAt: 0, pending: false, remote: false });
  const openTicket = useRef(0);
  const manual = useRef<AbortController>(undefined);
  useEffect(
    () => (): void => {
      manual.current?.abort();
    },
    [store, offline],
  );
  const fileManager = fileManagerName(targets);

  // One store per connection and chat; the old one aborts everything it had.
  useEffect(() => {
    if (!client || !rootSessionId) return;
    const next = new FilesStore(api, client, rootSessionId, remote, (code) => {
      accessError.current?.(code);
    });
    const stopReset = next.onReset((removed, previousPrimary) => {
      setResetVersion((value) => value + 1);
      // Only removed folders lose their previews and open folders; tabs
      // without them keep their identity (no re-render). A ref without a
      // folder meant the old primary, so it is pinned there first.
      if (next.remote || removed.size === 0) return;
      updateTabs("files", (state: FilesTabState) =>
        withoutProject(withPrimaryFolder(state, previousPrimary), removed),
      );
    });
    setStore(next);
    return (): void => {
      stopReset();
      next.dispose();
      setStore((current) => (current === next ? undefined : current));
    };
  }, [api, client, rootSessionId, updateTabs, remote, foldersKey]);

  useSyncExternalStore(
    store?.subscribe ?? NO_SUBSCRIPTION,
    store?.getVersion ?? NO_VERSION,
  );
  const scope = store?.scope;

  // Only the selected Files tab of an open panel is watched; anything else
  // releases the server's watchers (06 §2.2 item 2).
  const { open, tabs, activeTabId } = panel.state;
  const active = tabs.find((tab) => tab.id === activeTabId);
  const activeFiles = active?.kind === "files" ? active.state : undefined;
  const watched = open ? activeFiles : undefined;
  const visibleId =
    watched && !offline && store?.rootSessionId === rootSessionId
      ? activeTabId
      : undefined;
  const offlineStore = useRef<FilesStore | undefined>(undefined);
  useLayoutEffect(() => {
    store?.setVisible(!!visibleId);
    if (offlineStore.current === store && visibleId)
      store?.refreshVisible("reconnect");
    offlineStore.current = offline ? store : undefined;
    return (): void => {
      store?.setVisible(false);
    };
  }, [store, visibleId, offline]);
  useEffect(() => {
    if (!store || !scope) return;
    store.setWatches(
      watched
        ? watchTargets(watched, shownPlace(watched, scope), store.onDemand)
        : [],
    );
  }, [store, watched, scope]);

  // Previews of every Files tab stay cached so switching tabs shows them at once.
  const retainedKey = JSON.stringify(
    tabs.flatMap((tab) =>
      tab.kind === "files" && tab.state.preview
        ? [
            {
              root: tab.state.preview.root,
              path: tab.state.preview.path,
              ...(tab.state.preview.workspace === undefined
                ? {}
                : { workspace: tab.state.preview.workspace }),
            },
          ]
        : [],
    ),
  );
  useEffect(() => {
    store?.retainPreviews(
      JSON.parse(retainedKey) as PreviewRef[],
      activeFiles?.preview,
    );
  }, [store, retainedKey, activeFiles?.preview]);

  // Switching back to the window catches changes a network drive never reported.
  useEffect(() => {
    if (!store || store.onDemand) return;
    let last = 0;
    const refresh = (): void => {
      // The scope may have named a device since this store was created.
      if (store.onDemand || document.visibilityState !== "visible") return;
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

  const panelRef = useRef({
    activeFiles,
    open,
    tabs,
    revealPage,
    rootSessionId,
  });
  panelRef.current = { activeFiles, open, tabs, revealPage, rootSessionId };

  const currentFilesTabState = (): FilesTabState => {
    const current = panelRef.current;
    return (
      current.activeFiles ??
      current.tabs.find(
        (tab): tab is Extract<typeof tab, { kind: "files" }> =>
          tab.kind === "files",
      )?.state ??
      {}
    );
  };

  const openFile = useCallback(
    (ref: OpenFileRequest): void => {
      const current = panelRef.current;
      if (store?.remote || ref.sessionId !== current.rootSessionId) return;
      const state = currentFilesTabState();
      if (
        ref.root === "host" &&
        state.preview?.root === "host" &&
        state.preview.path === ref.path &&
        // A newly shown Files view refreshes cached content on mount.
        ((current.open && current.activeFiles) ||
          !store?.preview(ref.root, ref.path)?.content)
      ) {
        store?.loadPreview(ref.root, ref.path, { silent: true });
      }
      current.revealPage("files", withOpenedFile(state, ref));
    },
    [store],
  );

  const openOutside = useCallback(
    (outside: {
      readonly sessionId: string;
      readonly path: string;
      readonly line?: number;
    }): void => {
      const current = panelRef.current;
      if (outside.sessionId !== current.rootSessionId) return;
      current.revealPage(
        "files",
        withOpenedOutside(currentFilesTabState(), {
          path: outside.path,
          ...(outside.line !== undefined ? { line: outside.line } : {}),
        }),
      );
    },
    [],
  );

  const openTarget = useCallback(
    (raw: string): void => {
      if (!store || !rootSessionId || store.rootSessionId !== rootSessionId)
        return;
      const ticket = ++openTicket.current;
      manual.current?.abort();
      const remoteFile = store.remote || remote;
      if (remoteFile && !possibleVisualLink(raw)) {
        onError(t("panel.outOfScope"));
        return;
      }
      if (remoteFile) {
        if (offline) return;
        const controller = new AbortController();
        manual.current = controller;
        const current = (): boolean =>
          !controller.signal.aborted &&
          !store.isDisposed &&
          openTicket.current === ticket;
        void store
          .sessionFileScope(controller.signal, true)
          .then((scope) => {
            if (!current()) return;
            const ref = scope && sessionVisualTarget(raw, scope);
            if (!ref) {
              onError(t("panel.outOfScope"));
              return;
            }
            panelRef.current.revealPage(
              "files",
              withOpenedFile(currentFilesTabState(), {
                root: "session",
                ...ref,
              }),
            );
          })
          .catch(() => {
            if (current()) onError(t("panel.filesError"));
          });
        return;
      }
      const apply = (scope: FilesScopeState | undefined): void => {
        if (store.isDisposed || openTicket.current !== ticket) return;
        if (store.remote) return;
        const visual = scope && sessionVisualTarget(raw, scope);
        if (visual) {
          openFile({ sessionId: rootSessionId, root: "session", ...visual });
          return;
        }
        const resolved = resolveFileRefTarget(
          raw,
          scope ?? { workspaceDirectory: null },
        );
        if (!resolved) return;
        if (!scope) {
          openOutside({
            sessionId: rootSessionId,
            path: resolved.path,
            ...(resolved.line !== undefined ? { line: resolved.line } : {}),
          });
          return;
        }
        openFile({
          sessionId: rootSessionId,
          root: resolved.kind === "in-root" ? resolved.root : "host",
          path: resolved.path,
          ...(resolved.kind === "in-root" && resolved.workspace !== undefined
            ? { workspace: resolved.workspace }
            : {}),
          ...(resolved.line !== undefined ? { line: resolved.line } : {}),
        });
      };
      if (store.scope.status === "ready") {
        apply(store.scope);
        return;
      }
      void store.waitForScope().then(apply);
    },
    [store, rootSessionId, openFile, openOutside, offline, remote, onError],
  );

  // Kept stable across normal FilesStore reads so MarkdownBlock does not reload
  // inline images on unrelated tree/preview updates; refreshes on scope reset.
  const loadImage = useCallback<MarkdownImageLoader>(
    async (src, signal) => {
      void resetVersion;
      const aborted = (): boolean => signal.aborted;
      if (
        !store ||
        !rootSessionId ||
        store.rootSessionId !== rootSessionId ||
        aborted()
      )
        return undefined;
      if (!parseFileLinkTarget(src)) return undefined;
      const scope =
        store.scope.status === "ready"
          ? store.scope
          : await store.waitForScope(signal);
      if (!scope || store.remote || store.isDisposed || aborted())
        return undefined;
      const resolved = resolveFileRefTarget(src, scope);
      if (!resolved) return undefined;
      return store.readImage(
        resolved.kind === "in-root" ? resolved.root : "host",
        resolved.path,
        signal,
        resolved.kind === "in-root" ? resolved.workspace : undefined,
      );
    },
    [store, rootSessionId, resetVersion],
  );

  // The whole file arrives before the save starts, so a move mid-way saves nothing.
  const download = useCallback(
    (ref: EntryRef): void => {
      const generation = store?.scope.fileGeneration;
      if (!store || !rootSessionId || generation === undefined) return;
      api
        .download({
          rootSessionId,
          fileGeneration: generation,
          root: ref.root,
          path: ref.path,
          ...(ref.root === "workspace"
            ? {
                workspace:
                  ref.workspace ?? store.scope.workspaceDirectory ?? undefined,
              }
            : {}),
        })
        .then(
          (file) => {
            if (store.scope.fileGeneration === file.fileGeneration)
              downloadBlob(file.blob, file.filename);
          },
          (error: unknown) => {
            if (scopeMoved(error)) store.refreshScope(true);
            const text = downloadErrorText(error, fileManager);
            if (text) onError(text);
          },
        );
    },
    [api, store, rootSessionId, fileManager, onError],
  );

  // A remote browser is refused for good; any other failure hides “Open in”
  // until the next menu asks again (06 §3).
  const loadTargets = useCallback(
    (force = false): void => {
      const state = probe.current;
      if (state.remote || state.pending) return;
      if (!force && Date.now() - state.checkedAt < OPEN_TARGETS_TTL_MS) return;
      state.pending = true;
      api.openTargets().then(
        (next) => {
          state.pending = false;
          state.checkedAt = Date.now();
          setTargets(next);
        },
        (error: unknown) => {
          state.pending = false;
          state.checkedAt = 0;
          state.remote =
            isDaemonRequestError(error) &&
            error.code === FILE_ERROR_CODES.EXTERNAL_OPEN_LOOPBACK_ONLY;
          setTargets(undefined);
        },
      );
    },
    [api],
  );
  // Known before the first menu, so notes can name the file manager.
  useEffect(() => {
    if (client && !remote) loadTargets();
  }, [client, remote, loadTargets]);

  const openIn = useCallback(
    (ref: EntryRef, target: ExternalOpenAppId, label: string): void => {
      const generation = store?.scope.fileGeneration;
      if (!store || !rootSessionId || generation === undefined) return;
      if (store.remote) return;
      api
        .open({
          rootSessionId,
          fileGeneration: generation,
          root: ref.root,
          path: ref.path,
          ...(ref.root === "workspace"
            ? {
                workspace:
                  ref.workspace ?? store.scope.workspaceDirectory ?? undefined,
              }
            : {}),
          target,
        })
        .catch((error: unknown) => {
          if (scopeMoved(error)) store.refreshScope(true);
          if (isQuiet(error)) return;
          // The app was uninstalled since the last check: ask again.
          if (
            isDaemonRequestError(error) &&
            error.code === FILE_ERROR_CODES.OPEN_TARGET_UNAVAILABLE
          )
            loadTargets(true);
          onError(t("panel.openError", { name: label }));
        });
    },
    [api, store, rootSessionId, loadTargets, onError],
  );

  const copy = useCallback(
    (text: string): void => {
      void writeClipboard(text).then((copied) => {
        if (!copied) onError(t("panel.clipboardError"));
      });
    },
    [onError],
  );

  return {
    store,
    openFile,
    openTarget,
    loadImage,
    download,
    targets: remote || store?.remote ? undefined : targets,
    loadTargets,
    openIn,
    copy,
  };
}
