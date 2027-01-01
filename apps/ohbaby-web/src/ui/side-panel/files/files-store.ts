import { isVisualFile } from "./file-format.js";
import type {
  DirectoryListing,
  FileRoot,
  FilesSseEvent,
  UiBackendClient,
  UiSessionFileScope,
  UiWorkspaceSelection,
  WatchTarget,
} from "ohbaby-sdk";
import { FILE_ERROR_CODES, FILE_WATCH_MAX_TARGETS } from "ohbaby-sdk";
import { isDaemonRequestError } from "../../../api/daemon/http.js";
import {
  FileBindingChangedError,
  type FilePreviewContent,
  type PreviewRoot,
  type SessionFilesApi,
} from "../../../api/daemon/session-files.js";
import {
  parentDir,
  refKey,
  selectedFolders,
  splitRefKey,
} from "./file-paths.js";

/**
 * Why a directory has no listing to show; silent reloads never set it except
 * `gone`, a folder that 404'd: it stays cached so pages do not read it again
 * until its parent lists it once more.
 */
export type DirectoryError =
  | "unsupported"
  | "denied"
  | "failed"
  | "missing-root"
  | "gone";

export interface DirectoryState {
  /** The last good listing; a failed silent reload keeps it. */
  readonly listing?: DirectoryListing;
  /** A read the user is waiting for (first load or Retry). */
  readonly loading: boolean;
  readonly error?: DirectoryError;
}

export type PreviewError = "gone" | "denied" | "failed" | "local-only";

export interface PreviewState {
  /** The last good content; text stays on screen while a reload runs. */
  readonly content?: FilePreviewContent;
  readonly loading: boolean;
  readonly error?: PreviewError;
}

export interface FilesScopeState {
  readonly remote?: boolean;
  readonly status: "loading" | "ready" | "error";
  readonly fileGeneration?: string;
  readonly workspaceDirectory: string | null;
  /** The session's other selected folders, after the primary one. */
  readonly additionalWorkspaceDirectories: readonly string[];
  readonly sessionRootPath?: string;
}

/** A file some tab previews. */
export interface PreviewRef {
  readonly root: PreviewRoot;
  readonly path: string;
  readonly workspace?: string;
}

/** Where a read goes: `workspace` names a selected folder, absent the primary one. */
export interface LoadOptions {
  readonly silent?: boolean;
  readonly retried?: boolean;
  readonly workspace?: string;
}

interface Load {
  readonly controller: AbortController;
  readonly generation: string;
}

/** A failure that only means "this answer is stale": drop it, no message. */
function isStale(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof FileBindingChangedError) return true;
  if (!isDaemonRequestError(error)) return false;
  return (
    error.code === "SESSION_SCOPE_CHANGED" ||
    error.code === "PERMISSION_SCOPE_CHANGED"
  );
}

function codeOf(error: unknown): string | undefined {
  return isDaemonRequestError(error) ? error.code : undefined;
}

function statusOf(error: unknown): number | undefined {
  return isDaemonRequestError(error) ? error.status : undefined;
}

/** The project folder itself is gone (06 §3: a 404 at the root, or an unloaded instance). */
function isMissingRoot(error: unknown): boolean {
  const code = codeOf(error);
  return (
    code === FILE_ERROR_CODES.FILE_NOT_FOUND ||
    code === "directory-unavailable" ||
    code === "directory-not-directory"
  );
}

/**
 * Everything the Files pages of one root session read from the daemon: the
 * file generation, a shared directory cache, the previews tabs show and the
 * watched directories of the visible tab (06 §2.2). It lives in the always
 * mounted `AppController`, so switching tabs or collapsing the panel keeps
 * it; a new client or root session gets a new store.
 *
 * Every read captures the generation it was sent under and applies only when
 * that generation, the response's echo and the current one agree, so a late
 * answer about the old project never lands after a move.
 */
export class FilesStore {
  private scopeState: FilesScopeState = {
    status: "loading",
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
  };
  private readonly directories = new Map<string, DirectoryState>();
  private readonly previews = new Map<string, PreviewState>();
  private readonly directoryLoads = new Map<string, Load>();
  private readonly previewLoads = new Map<string, Load>();
  private scopeRevision = 0;
  private writingVisual = false;
  private readonly deferredVisuals = new Set<string>();

  /** Ignore incidental refreshes while the agent may still be editing the page. */
  setVisualWriteActive(active: boolean): void {
    this.writingVisual = active;
  }

  finishVisualWrite(success: boolean): Set<string> {
    this.writingVisual = false;
    const changed = new Set(this.deferredVisuals);
    this.deferredVisuals.clear();
    if (success) {
      for (const path of changed)
        this.loadPreview("session", path, { silent: true });
    }
    return changed;
  }
  private retainedRefs: readonly PreviewRef[] = [];
  private scopeLoad: AbortController | undefined;
  /** The chat may have left this instance: ask before using its binding. */
  private mayHaveMoved = false;
  private readonly scopeWaiters = new Set<
    (scope: FilesScopeState | undefined) => void
  >();
  private readonly listeners = new Set<() => void>();
  private readonly resetListeners = new Set<
    (removed: ReadonlySet<string>, previousPrimary: string | null) => void
  >();
  private version = 0;
  private disposed = false;
  private suspended = false;
  private visible = false;
  private onDevice: boolean;
  private reconnecting = false;

  /** Keep cached remote content read-only until this reconnect's reads finish. */
  get recovering(): boolean {
    return this.reconnecting;
  }
  private lastFinishedRun?: string;
  private readonly cleanups: (() => void)[] = [];

  // Watch sync (06 §2.2 item 3): one request at a time, the latest list wins.
  private desiredWatches: readonly WatchTarget[] = [];
  private acceptedWatches = new Set<string>();
  private watchRevision = 0;
  private watchSending = false;
  private watchDirty = false;
  private waitingForScratch = false;

  constructor(
    private readonly api: SessionFilesApi,
    client: UiBackendClient,
    readonly rootSessionId: string,
    remote = false,
    private readonly onAccessError?: (code: string) => void,
  ) {
    this.onDevice = remote;
    this.suspended = this.onDemand;
    this.cleanups.push(
      api.subscribe((event) => {
        if (!this.onDemand) this.receive(event);
      }),
      client.subscribeEvents((event) => {
        if (this.onDemand) {
          const ended =
            event.type === "run.interrupted" &&
            event.sessionId === rootSessionId
              ? event.runId
              : event.type === "run.updated" &&
                  event.run.sessionId === rootSessionId &&
                  (event.run.outcome || event.run.endedAt)
                ? event.run.id
                : undefined;
          if (ended && ended !== this.lastFinishedRun) {
            this.lastFinishedRun = ended;
            if (!this.suspended) this.refreshVisible();
          }
          return;
        }
        if (event.type === "run.updated") this.scratchMayExist();
        if (
          event.type === "session.resync-required" &&
          !event.disconnected &&
          event.sessionId === rootSessionId
        )
          this.reconnected();
      }),
    );
    if (!this.suspended) this.refreshScope();
  }

  get remote(): boolean {
    return this.onDevice;
  }

  get onDemand(): boolean {
    return this.remote || this.rootSessionId === "draft";
  }

  /** Stop a hidden tab's pending reads, retaining only previously received content. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!this.onDemand || this.disposed || this.suspended === !visible) return;
    this.suspended = !visible;
    if (visible) {
      this.refreshScope();
      return;
    }
    this.scopeLoad?.abort();
    this.abortAll();
    for (const [key, entry] of this.directories) {
      if (!entry.listing) this.directories.delete(key);
      else if (entry.loading)
        this.directories.set(key, { ...entry, loading: false });
    }
    for (const [key, entry] of this.previews) {
      if (!entry.content) this.previews.delete(key);
      else if (entry.loading)
        this.previews.set(key, { ...entry, loading: false });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const cleanup of this.cleanups) cleanup();
    this.abortAll();
    this.scopeLoad?.abort();
    this.resolveScopeWaiters(undefined);
    for (const preview of this.previews.values()) revokePreview(preview);
    this.deferredVisuals.clear();
    this.previews.clear();
    this.listeners.clear();
    this.resetListeners.clear();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  // ---- React binding ------------------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Changes whenever anything the pages show changed. */
  readonly getVersion = (): number => this.version;

  /**
   * Fires when the file generation moves on (a move, removal or restore)
   * with the folders that left the selection: tabs drop their previews and
   * expanded folders there, and keep the rest (04 §2.1).
   */
  onReset(
    listener: (
      removed: ReadonlySet<string>,
      previousPrimary: string | null,
    ) => void,
  ): () => void {
    this.resetListeners.add(listener);
    return () => {
      this.resetListeners.delete(listener);
    };
  }

  get scope(): FilesScopeState {
    return this.scopeState;
  }

  directory(
    root: FileRoot,
    dir: string,
    workspace?: string,
  ): DirectoryState | undefined {
    return this.directories.get(this.key(root, dir, workspace));
  }

  preview(
    root: PreviewRoot,
    path: string,
    workspace?: string,
  ): PreviewState | undefined {
    return this.previews.get(this.key(root, path, workspace));
  }

  /** The actual folder a `workspace` read goes to; absent means the primary one. */
  folderOf(root: PreviewRoot, workspace?: string): string | undefined {
    if (root !== "workspace") return undefined;
    return workspace ?? this.scopeState.workspaceDirectory ?? undefined;
  }

  private key(root: PreviewRoot, path: string, workspace?: string): string {
    return refKey(root, path, this.folderOf(root, workspace));
  }

  /** Older servers echo watch entries without their folder: the primary one. */
  private watchKey(target: WatchTarget): string {
    return this.key(target.root, target.dir, target.workspace);
  }

  /** Keys of the previews tabs show; a ref without a folder means the primary. */
  private retained(): Set<string> {
    return new Set(
      this.retainedRefs.map((ref) =>
        this.key(ref.root, ref.path, ref.workspace),
      ),
    );
  }

  private emit(): void {
    if (this.disposed) return;
    if (!this.directoryLoads.size && !this.previewLoads.size)
      this.reconnecting = false;
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  // ---- Scope ----------------------------------------------------------------

  /** Waits until the scope is ready, or returns undefined on error/abort/dispose. */
  waitForScope(signal?: AbortSignal): Promise<FilesScopeState | undefined> {
    if (this.disposed || signal?.aborted) return Promise.resolve(undefined);
    if (this.scopeState.status === "ready") {
      return Promise.resolve(this.scopeState);
    }
    if (this.scopeState.status === "error") {
      this.refreshScope();
    }
    return new Promise((resolve) => {
      const finish = (scope: FilesScopeState | undefined): void => {
        this.scopeWaiters.delete(finish);
        signal?.removeEventListener("abort", onAbort);
        resolve(scope);
      };
      const onAbort = (): void => {
        finish(undefined);
      };
      this.scopeWaiters.add(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private resolveScopeWaiters(scope: FilesScopeState | undefined): void {
    if (this.scopeWaiters.size === 0) return;
    const waiters = [...this.scopeWaiters];
    this.scopeWaiters.clear();
    for (const waiter of waiters) waiter(scope);
  }

  /**
   * Reads the authoritative generation; a new one resets every cache. After a
   * possible move it first asks where the chat is: an instance it left refuses
   * the old binding, and the client that follows it brings its own store.
   */
  refreshScope(mayHaveMoved = false): void {
    if (this.suspended || this.disposed) return;
    if (mayHaveMoved) this.mayHaveMoved = true;
    this.scopeLoad?.abort();
    const controller = new AbortController();
    this.scopeLoad = controller;
    const read = async (): Promise<UiSessionFileScope | undefined> => {
      if (this.mayHaveMoved) {
        // Without an answer the scope read itself tells, or reports, the state.
        const owner = await this.api
          .owner(this.rootSessionId)
          .catch(() => undefined);
        if (controller.signal.aborted || this.disposed) return undefined;
        if (owner && !owner.here) {
          this.leave(owner);
          return undefined;
        }
      }
      return this.api.scope(this.rootSessionId, controller.signal);
    };
    read().then(
      (scope) => {
        if (!scope || controller.signal.aborted || this.disposed) return;
        this.mayHaveMoved = false;
        // Just after a first send the page may not know the chat's device yet.
        if (scope.remote && !this.onDevice) {
          this.onDevice = true;
          this.suspended = !this.visible;
        }
        this.acceptScope(
          scope.fileGeneration,
          scope.workspaceDirectory,
          scope.additionalWorkspaceDirectories ?? [],
          scope.sessionRootPath,
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted || this.disposed) return;
        this.onAccessError?.(codeOf(error) ?? "");
        if (isStale(error)) {
          this.resolveScopeWaiters(
            this.scopeState.status === "ready" ? this.scopeState : undefined,
          );
          return;
        }
        if (this.scopeState.status === "ready") {
          this.resolveScopeWaiters(this.scopeState);
          return;
        }
        this.scopeState = { ...this.scopeState, status: "error" };
        this.resolveScopeWaiters(undefined);
        this.emit();
      },
    );
  }

  /**
   * Another instance serves the chat now. Without a generation nothing more is
   * asked of this one; removed folders leave the tabs at once.
   */
  private leave(next: UiWorkspaceSelection): void {
    const before = this.scopeState;
    this.abortAll();
    this.directories.clear();
    for (const preview of this.previews.values()) revokePreview(preview);
    this.deferredVisuals.clear();
    this.previews.clear();
    this.scopeState = {
      status: "loading",
      workspaceDirectory: next.workspaceDirectory,
      additionalWorkspaceDirectories: next.additionalWorkspaceDirectories,
    };
    this.notifyReset(before);
    this.emit();
  }

  /** Tells the tabs which folders the selection lost since `before`. */
  private notifyReset(before: FilesScopeState): void {
    const kept = new Set(selectedFolders(this.scopeState));
    const removed = new Set(
      selectedFolders(before).filter((folder) => !kept.has(folder)),
    );
    for (const listener of this.resetListeners)
      listener(removed, before.workspaceDirectory);
  }

  private acceptScope(
    fileGeneration: string,
    workspaceDirectory: string | null,
    additionalWorkspaceDirectories: readonly string[],
    sessionRootPath: string | undefined,
  ): void {
    const previous = this.scopeState.fileGeneration;
    const before = this.scopeState;
    const nextSessionRoot =
      previous === fileGeneration
        ? (sessionRootPath ?? this.scopeState.sessionRootPath)
        : sessionRootPath;
    if (
      previous === fileGeneration &&
      this.scopeState.workspaceDirectory === workspaceDirectory &&
      sameList(
        this.scopeState.additionalWorkspaceDirectories,
        additionalWorkspaceDirectories,
      ) &&
      this.scopeState.sessionRootPath === nextSessionRoot
    ) {
      if (this.scopeState.status !== "ready") {
        this.scopeState = { ...this.scopeState, status: "ready" };
        this.emit();
      }
      this.resolveScopeWaiters(this.scopeState);
      return;
    }
    this.scopeState = {
      ...(this.remote ? { remote: true } : {}),
      status: "ready",
      fileGeneration,
      workspaceDirectory,
      additionalWorkspaceDirectories,
      ...(nextSessionRoot !== undefined
        ? { sessionRootPath: nextSessionRoot }
        : {}),
    };
    if (previous !== undefined && previous !== fileGeneration) {
      // Nothing read under the old generation may land any more. Folders
      // still selected keep what they show until the new reads replace it;
      // removed ones (and a moved session area) drop everything.
      this.abortAll();
      const kept = new Set(selectedFolders(this.scopeState));
      const keep = (key: string): boolean => {
        const ref = splitRefKey(key);
        if (ref.root === "workspace")
          return ref.workspace !== undefined && kept.has(ref.workspace);
        return (
          ref.root === "host" || before.sessionRootPath === nextSessionRoot
        );
      };
      for (const [key, state] of this.directories)
        if (!keep(key) || state.listing === undefined)
          this.directories.delete(key);
      for (const [key, preview] of this.previews)
        if (!keep(key) || preview.content === undefined) {
          revokePreview(preview);
          this.previews.delete(key);
        }
      this.acceptedWatches = new Set();
      this.notifyReset(before);
      if (!this.onDemand) {
        for (const key of [...this.directories.keys()]) {
          const ref = splitRefKey(key);
          if (ref.root !== "host")
            this.loadDirectory(ref.root, ref.path, {
              silent: true,
              ...(ref.workspace === undefined
                ? {}
                : { workspace: ref.workspace }),
            });
        }
        for (const key of [...this.previews.keys()]) {
          const ref = splitRefKey(key);
          this.loadPreview(ref.root, ref.path, {
            silent: true,
            ...(ref.workspace === undefined
              ? {}
              : { workspace: ref.workspace }),
          });
        }
      }
    }
    this.resolveScopeWaiters(this.scopeState);
    this.emit();
    this.syncWatches();
  }

  private abortAll(): void {
    this.reconnecting = false;
    for (const load of this.directoryLoads.values()) load.controller.abort();
    for (const load of this.previewLoads.values()) load.controller.abort();
    this.directoryLoads.clear();
    this.previewLoads.clear();
  }

  /** Handles errors every Files call shares; true when nothing else should happen. */
  private settledByScope(error: unknown): boolean {
    const code = codeOf(error);
    this.onAccessError?.(code ?? "");
    if (
      code === FILE_ERROR_CODES.FILE_SCOPE_CHANGED ||
      code === FILE_ERROR_CODES.WORKSPACE_NOT_BOUND ||
      code === FILE_ERROR_CODES.WORKSPACE_NOT_SELECTED
    ) {
      this.refreshScope(true);
      return true;
    }
    return isStale(error);
  }

  // ---- Directories ----------------------------------------------------------

  /**
   * Reads one directory level. A `silent` read (event, focus, tab switch)
   * keeps what is shown and reports nothing unless the directory is gone.
   */
  loadDirectory(root: FileRoot, dir: string, options: LoadOptions = {}): void {
    const generation = this.scopeState.fileGeneration;
    if (generation === undefined || this.disposed || this.suspended) return;
    const workspace = this.folderOf(root, options.workspace);
    const key = refKey(root, dir, workspace);
    this.directoryLoads.get(key)?.controller.abort();
    const controller = new AbortController();
    this.directoryLoads.set(key, { controller, generation });
    const before = this.directories.get(key);
    if (!options.silent || before?.listing === undefined) {
      this.directories.set(key, {
        listing: before?.listing,
        loading: true,
      });
      this.emit();
    }
    const current = (): boolean =>
      !controller.signal.aborted &&
      !this.disposed &&
      this.scopeState.fileGeneration === generation &&
      this.directoryLoads.get(key)?.controller === controller;
    this.api
      .list({
        rootSessionId: this.rootSessionId,
        fileGeneration: generation,
        root,
        path: dir,
        ...(workspace === undefined ? {} : { workspace }),
        signal: controller.signal,
      })
      .then(
        (listing) => {
          if (!current()) return;
          this.directoryLoads.delete(key);
          if (listing.fileGeneration !== generation) {
            this.refreshScope();
            return;
          }
          if (root === "workspace" && !listing.workspaceBound) {
            this.refreshScope();
            return;
          }
          this.directories.set(key, { listing, loading: false });
          // A folder that came back may be read again.
          for (const entry of listing.entries) {
            const child = refKey(root, entry.path, workspace);
            if (
              this.directories.get(child)?.error === "gone" &&
              !(this.remote && entry.kind === "symlink")
            )
              this.directories.delete(child);
          }
          this.emit();
        },
        (error: unknown) => {
          if (!current()) return;
          this.directoryLoads.delete(key);
          if (this.settledByScope(error)) {
            this.settle(key);
            return;
          }
          this.directoryFailed(root, dir, error, { ...options, workspace });
        },
      );
  }

  private settle(key: string): void {
    const state = this.directories.get(key);
    if (state?.loading) {
      this.directories.set(key, { listing: state.listing, loading: false });
      this.emit();
    }
  }

  private directoryFailed(
    root: FileRoot,
    dir: string,
    error: unknown,
    options: LoadOptions,
  ): void {
    const key = this.key(root, dir, options.workspace);
    const code = codeOf(error);
    if (code === FILE_ERROR_CODES.SESSION_FILES_UNAVAILABLE) {
      this.directories.set(key, { loading: false, error: "unsupported" });
      this.emit();
      return;
    }
    if (dir === "" && root === "workspace" && isMissingRoot(error)) {
      this.directories.set(key, { loading: false, error: "missing-root" });
      this.emit();
      return;
    }
    if (code === FILE_ERROR_CODES.FILE_NOT_FOUND && dir !== "") {
      // The folder went away: its parent's listing will say so.
      this.directories.set(key, { loading: false, error: "gone" });
      this.emit();
      this.loadDirectory(root, parentDir(dir), {
        silent: true,
        workspace: options.workspace,
      });
      return;
    }
    if (
      !options.retried &&
      (code === FILE_ERROR_CODES.PATH_OUTSIDE_ROOT ||
        code === FILE_ERROR_CODES.INVALID_FILE_PATH)
    ) {
      // An atomic save or a rebuilt folder can look like this for a moment.
      this.loadDirectory(root, dir, { ...options, retried: true });
      return;
    }
    const before = this.directories.get(key);
    if (
      options.silent &&
      before?.listing !== undefined &&
      !(
        this.remote &&
        (code === FILE_ERROR_CODES.FILE_ACCESS_DENIED ||
          statusOf(error) === 403)
      )
    ) {
      this.settle(key);
      return;
    }
    this.directories.set(key, {
      listing: this.remote ? undefined : before?.listing,
      loading: false,
      error:
        code === FILE_ERROR_CODES.FILE_ACCESS_DENIED || statusOf(error) === 403
          ? "denied"
          : "failed",
    });
    this.emit();
  }

  // ---- Previews -------------------------------------------------------------

  /** Previews no tab shows any more are dropped (and their images revoked). */
  private activePreview?: PreviewRef;
  retainPreviews(refs: readonly PreviewRef[], active?: PreviewRef): void {
    this.activePreview = active;
    this.retainedRefs = refs;
    const retained = this.retained();
    let changed = false;
    for (const [key, preview] of this.previews) {
      if (retained.has(key)) continue;
      this.previewLoads.get(key)?.controller.abort();
      this.previewLoads.delete(key);
      revokePreview(preview);
      this.previews.delete(key);
      changed = true;
    }
    if (changed) this.emit();
  }

  /**
   * Reads a local raster image for inline Markdown display (A6).
   * Unlike `loadPreview`, this bypasses `previews` and `retainPreviews`; the
   * caller owns and must revoke the returned blob ObjectURL.
   */
  async readImage(
    root: PreviewRoot,
    path: string,
    signal?: AbortSignal,
    folder?: string,
  ): Promise<string | undefined> {
    const alive = (): boolean => !this.disposed && !this.suspended;
    const aborted = (): boolean => signal?.aborted ?? false;
    if (!alive() || aborted()) return undefined;
    const scope =
      this.scopeState.status === "ready"
        ? this.scopeState
        : await this.waitForScope(signal);
    const generation = scope?.fileGeneration;
    if (!scope || generation === undefined || !alive() || aborted())
      return undefined;
    if (root === "workspace" && scope.workspaceDirectory === null)
      return undefined;
    const workspace = this.folderOf(root, folder);
    try {
      const content = await this.api.read({
        rootSessionId: this.rootSessionId,
        fileGeneration: generation,
        root,
        path,
        ...(workspace === undefined ? {} : { workspace }),
        signal,
      });
      if (content.kind !== "image") return undefined;
      if (
        !alive() ||
        aborted() ||
        content.fileGeneration !== generation ||
        this.scopeState.fileGeneration !== generation
      ) {
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(content.url);
        }
        if (content.fileGeneration !== generation && alive()) {
          this.refreshScope();
        }
        return undefined;
      }
      return content.url;
    } catch (error: unknown) {
      if (alive() && !aborted()) this.settledByScope(error);
      return undefined;
    }
  }

  /**
   * A closed SSH tab deliberately has no background loads. Resolve an explicit
   * link without waking its tree, and only connect on a user's click.
   */
  async sessionFileScope(
    signal: AbortSignal,
    manual: boolean,
  ): Promise<FilesScopeState | undefined> {
    if (signal.aborted || this.disposed || this.rootSessionId === "draft")
      return;
    if (
      !this.suspended &&
      this.scopeState.status === "ready" &&
      this.scopeState.sessionRootPath
    )
      return this.scopeState;
    if (!this.onDemand && this.scopeState.status === "loading") {
      const scope = await this.waitForScope(signal);
      if (scope?.sessionRootPath || !this.remote) return scope;
    }
    const revision = this.scopeRevision;
    const before = this.scopeState.fileGeneration;
    const current = (): boolean =>
      !signal.aborted &&
      !this.disposed &&
      revision === this.scopeRevision &&
      this.scopeState.fileGeneration === before;
    const scope = await this.api
      .scope(this.rootSessionId, signal)
      .catch((error: unknown) => {
        if (current()) this.settledByScope(error);
        throw error;
      });
    if (!current() || scope.sessionId !== this.rootSessionId) return;
    let root = scope.sessionRootPath;
    if (!root && manual && scope.remote) {
      const listing = await this.api
        .list({
          rootSessionId: this.rootSessionId,
          fileGeneration: scope.fileGeneration,
          root: "session",
          path: "",
          signal,
        })
        .catch((error: unknown) => {
          if (current()) this.settledByScope(error);
          throw error;
        });
      if (!current() || listing.fileGeneration !== scope.fileGeneration) return;
      root = listing.rootPath;
    }
    if (!root) return;
    if (scope.remote) {
      this.onDevice = true;
      this.suspended = !this.visible;
    }
    this.acceptScope(
      scope.fileGeneration,
      scope.workspaceDirectory,
      scope.additionalWorkspaceDirectories ?? [],
      root,
    );
    return this.scopeState;
  }

  /** Read the candidate once. Only a page that started can replace the visible one. */
  async prepareVisual(
    path: string,
    signal: AbortSignal,
  ): Promise<
    | {
        content: Extract<FilePreviewContent, { kind: "text" }>;
        accept: () => boolean;
      }
    | undefined
  > {
    const revision = this.scopeRevision;
    const generation = this.scopeState.fileGeneration;
    if (!generation || this.disposed || signal.aborted) return;
    const key = this.key("session", path);
    const current = (): boolean =>
      !signal.aborted &&
      !this.disposed &&
      revision === this.scopeRevision &&
      this.scopeState.fileGeneration === generation;
    const content = await this.api
      .read({
        rootSessionId: this.rootSessionId,
        fileGeneration: generation,
        root: "session",
        path,
        signal,
      })
      .catch((error: unknown) => {
        if (current()) this.settledByScope(error);
        throw error;
      });
    if (content.kind === "image") URL.revokeObjectURL(content.url);
    if (
      !current() ||
      content.fileGeneration !== generation ||
      content.kind !== "text"
    )
      return;
    return {
      content,
      accept: (): boolean => {
        if (!current()) return false;
        this.previewLoads.get(key)?.controller.abort();
        this.previewLoads.delete(key);
        const before = this.previews.get(key);
        if (before) revokePreview(before);
        this.previews.set(key, { content, loading: false });
        this.emit();
        return true;
      },
    };
  }

  loadPreview(
    root: PreviewRoot,
    path: string,
    options: LoadOptions = {},
  ): void {
    const generation = this.scopeState.fileGeneration;
    if (generation === undefined || this.disposed || this.suspended) return;
    if (options.silent && this.writingVisual && isVisualFile({ root, path })) {
      this.deferredVisuals.add(path);
      return;
    }
    const workspace = this.folderOf(root, options.workspace);
    const key = refKey(root, path, workspace);
    this.previewLoads.get(key)?.controller.abort();
    const controller = new AbortController();
    this.previewLoads.set(key, { controller, generation });
    const before = this.previews.get(key);
    if (!options.silent || before?.content === undefined) {
      this.previews.set(key, {
        content: before?.content,
        loading: true,
        error: options.silent ? before?.error : undefined,
      });
      this.emit();
    }
    const current = (): boolean =>
      !controller.signal.aborted &&
      !this.disposed &&
      this.scopeState.fileGeneration === generation &&
      this.previewLoads.get(key)?.controller === controller;
    this.api
      .read({
        rootSessionId: this.rootSessionId,
        fileGeneration: generation,
        root,
        path,
        ...(workspace === undefined ? {} : { workspace }),
        signal: controller.signal,
      })
      .then(
        (content) => {
          if (!current() || content.fileGeneration !== generation) {
            if (content.kind === "image") URL.revokeObjectURL(content.url);
            if (current()) {
              this.previewLoads.delete(key);
              this.refreshScope();
            }
            return;
          }
          this.previewLoads.delete(key);
          const previous = this.previews.get(key);
          // The new image is in hand; only now may the old one go.
          if (previous) revokePreview(previous);
          this.previews.set(key, { content, loading: false });
          this.emit();
        },
        (error: unknown) => {
          if (!current()) return;
          this.previewLoads.delete(key);
          if (this.settledByScope(error)) {
            const state = this.previews.get(key);
            if (state?.loading) {
              this.previews.set(key, { ...state, loading: false });
              this.emit();
            }
            return;
          }
          this.previewFailed(root, path, error, { ...options, workspace });
        },
      );
  }

  private previewFailed(
    root: PreviewRoot,
    path: string,
    error: unknown,
    options: LoadOptions,
  ): void {
    const key = this.key(root, path, options.workspace);
    const code = codeOf(error);
    const before = this.previews.get(key);
    if (this.remote && code === "FILE_IS_DIRECTORY" && root !== "host") {
      const parentKey = this.key(root, parentDir(path), options.workspace);
      const parent = this.directories.get(parentKey);
      if (parent?.listing) {
        if (this.directories.get(key)?.error === "gone")
          this.directories.delete(key);
        this.directories.set(parentKey, {
          ...parent,
          listing: {
            ...parent.listing,
            entries: parent.listing.entries.map((entry) =>
              entry.path === path
                ? { ...entry, symlinkTargetKind: "directory" }
                : entry,
            ),
          },
        });
        if (before) revokePreview(before);
        this.previews.delete(key);
        this.emit();
        return;
      }
    }
    if (
      this.remote &&
      (code === FILE_ERROR_CODES.FILE_ACCESS_DENIED || statusOf(error) === 403)
    ) {
      if (before) revokePreview(before);
      this.previews.set(key, { loading: false, error: "denied" });
      this.emit();
      return;
    }
    if (
      code === FILE_ERROR_CODES.FILE_NOT_FOUND ||
      code === FILE_ERROR_CODES.EXTERNAL_OPEN_LOOPBACK_ONLY
    ) {
      if (before) revokePreview(before);
      const gone = code === FILE_ERROR_CODES.FILE_NOT_FOUND;
      this.previews.set(key, {
        loading: false,
        error: gone ? "gone" : "local-only",
      });
      this.emit();
      // Walk up (06 §3): the parent read tells a deleted file from a lost project.
      if (gone && root !== "host")
        this.loadDirectory(root, parentDir(path), {
          silent: true,
          workspace: options.workspace,
        });
      return;
    }
    if (
      !options.retried &&
      root !== "host" &&
      (code === FILE_ERROR_CODES.PATH_OUTSIDE_ROOT ||
        code === FILE_ERROR_CODES.INVALID_FILE_PATH)
    ) {
      this.loadPreview(root, path, { ...options, retried: true });
      return;
    }
    if (options.silent && before?.content !== undefined) {
      if (before.loading) {
        this.previews.set(key, { ...before, loading: false });
        this.emit();
      }
      return;
    }
    this.previews.set(key, {
      content: before?.content,
      loading: false,
      error:
        code === FILE_ERROR_CODES.FILE_ACCESS_DENIED || statusOf(error) === 403
          ? "denied"
          : "failed",
    });
    this.emit();
  }

  // ---- Change events --------------------------------------------------------

  private receive(event: FilesSseEvent): void {
    if (this.disposed || event.sessionId !== this.rootSessionId) return;
    if (event.type === "files.scope-changed") {
      this.scopeRevision++;
      // Only a new primary can move the chat to another instance.
      if (event.fileGeneration !== this.scopeState.fileGeneration)
        this.refreshScope(
          this.scopeState.status !== "ready" ||
            event.workspaceDirectory !== this.scopeState.workspaceDirectory,
        );
      return;
    }
    if (event.fileGeneration !== this.scopeState.fileGeneration) return;
    this.directoryChanged(event.root, event.dir, event.workspace);
  }

  /** One directory changed: re-read it if shown, and every preview inside it. */
  private directoryChanged(root: FileRoot, dir: string, folder?: string): void {
    const workspace = this.folderOf(root, folder);
    if (this.directories.has(refKey(root, dir, workspace)))
      this.loadDirectory(root, dir, { silent: true, workspace });
    for (const key of this.retained()) {
      const ref = splitRefKey(key);
      if (
        ref.root === root &&
        ref.workspace === workspace &&
        parentDir(ref.path) === dir
      )
        this.loadPreview(ref.root, ref.path, { silent: true, workspace });
    }
  }

  /**
   * Re-reads what the visible tab shows and re-sends its watch list under a
   * new revision: the fallback for missed events (06 §2.3 item 3).
   */
  refreshVisible(reason?: "reconnect"): void {
    if (this.suspended || this.disposed) return;
    if (reason === "reconnect" && this.remote) this.reconnecting = true;
    for (const target of this.desiredWatches)
      this.loadDirectory(target.root, target.dir, {
        silent: !this.reconnecting,
        workspace: target.workspace,
      });
    const preview = this.activePreview;
    const visible = this.onDemand
      ? preview
        ? [this.key(preview.root, preview.path, preview.workspace)]
        : []
      : this.retained();
    for (const key of visible) {
      const ref = splitRefKey(key);
      if (this.previews.has(key))
        this.loadPreview(ref.root, ref.path, {
          silent: !this.reconnecting,
          workspace: ref.workspace,
        });
    }
    if (this.reconnecting) this.emit();
    if (!this.onDemand) this.resyncWatches();
  }

  /**
   * Retry on a lost project folder (04 §2): the folder may be back, so read
   * it with the preview and folders the tab shows, and watch them again.
   */
  retryRoot(root: FileRoot, folder?: string): void {
    const workspace = this.folderOf(root, folder);
    if (
      !this.desiredWatches.some(
        (target) =>
          target.root === root &&
          target.workspace === workspace &&
          target.dir === "",
      )
    )
      this.loadDirectory(root, "", { workspace });
    this.refreshVisible();
  }

  /** The SSE stream is back: the generation may have moved while it was down. */
  private reconnected(): void {
    this.refreshScope();
    this.refreshVisible();
  }

  // ---- Watches --------------------------------------------------------------

  /** The visible tab's watched directories, most important first. */
  setWatches(targets: readonly WatchTarget[]): void {
    const unique = new Map<string, WatchTarget>();
    for (const target of targets) {
      if (!this.onDemand && unique.size >= FILE_WATCH_MAX_TARGETS) break;
      // Each watch names its actual folder, so the server never guesses.
      const workspace = this.folderOf(target.root, target.workspace);
      unique.set(
        this.watchKey(target),
        workspace === undefined
          ? { root: target.root, dir: target.dir }
          : { root: target.root, dir: target.dir, workspace },
      );
    }
    const next = [...unique.values()];
    if (
      next.length === this.desiredWatches.length &&
      next.every(
        (target, index) =>
          this.watchKey(target) === this.watchKey(this.desiredWatches[index]),
      )
    )
      return;
    this.desiredWatches = next;
    this.syncWatches();
  }

  /**
   * A run or a new terminal may have created `scratch/`; a watch the server
   * skipped because it was missing is asked for again (06 §1).
   */
  scratchMayExist(): void {
    if (this.waitingForScratch) this.resyncWatches();
  }

  /** Sends the same list again with a higher revision (focus, scratch appeared). */
  resyncWatches(): void {
    this.acceptedWatches = new Set();
    this.syncWatches();
  }

  private syncWatches(): void {
    if (this.disposed || this.onDemand) return;
    if (this.watchSending) {
      this.watchDirty = true;
      return;
    }
    const generation = this.scopeState.fileGeneration;
    if (generation === undefined) return;
    // Nothing was ever watched, so there is nothing to release either.
    if (this.watchRevision === 0 && this.desiredWatches.length === 0) return;
    const watches = this.desiredWatches;
    this.watchSending = true;
    this.watchDirty = false;
    this.watchRevision += 1;
    const revision = this.watchRevision;
    const finish = (): void => {
      this.watchSending = false;
      if (this.watchDirty) this.syncWatches();
    };
    this.api
      .watch({
        rootSessionId: this.rootSessionId,
        fileGeneration: generation,
        revision,
        watches,
      })
      .then(
        (result) => {
          if (
            this.disposed ||
            generation !== this.scopeState.fileGeneration ||
            watches !== this.desiredWatches
          ) {
            finish();
            return;
          }
          this.waitingForScratch = result.skippedMissing.length > 0;
          const rejected = new Set(
            result.rejected.map((entry) => this.watchKey(entry)),
          );
          const previous = this.acceptedWatches;
          this.acceptedWatches = new Set(
            watches
              .map((target) => this.watchKey(target))
              .filter((key) => !rejected.has(key)),
          );
          for (const entry of result.rejected) this.watchRejected(entry);
          // A watch that just became live may have missed a change: read once.
          for (const target of watches) {
            const key = this.watchKey(target);
            if (previous.has(key) || rejected.has(key)) continue;
            this.directoryChanged(target.root, target.dir, target.workspace);
          }
          finish();
        },
        (error: unknown) => {
          const code = codeOf(error);
          if (
            code === FILE_ERROR_CODES.WATCH_REVISION_CONFLICT &&
            isDaemonRequestError(error)
          ) {
            const last = error.lastRevision;
            if (last !== undefined && Number.isSafeInteger(last))
              this.watchRevision = Math.max(this.watchRevision, last);
            this.watchDirty = true;
          } else if (code === FILE_ERROR_CODES.FILE_SCOPE_CHANGED) {
            this.refreshScope(true);
          }
          // Other failures stay quiet; the next trigger sends the list again.
          finish();
        },
      );
  }

  private watchRejected(entry: WatchTarget & { readonly code: string }): void {
    if (
      entry.code === FILE_ERROR_CODES.WORKSPACE_NOT_BOUND ||
      entry.code === FILE_ERROR_CODES.WORKSPACE_NOT_SELECTED
    ) {
      this.refreshScope(true);
      return;
    }
    if (entry.code === FILE_ERROR_CODES.FILE_NOT_FOUND) {
      if (entry.root === "workspace" && entry.dir === "") {
        this.directories.set(this.key("workspace", "", entry.workspace), {
          loading: false,
          error: "missing-root",
        });
        this.emit();
        return;
      }
      if (entry.dir !== "")
        this.loadDirectory(entry.root, parentDir(entry.dir), {
          silent: true,
          workspace: entry.workspace,
        });
    }
  }
}

function revokePreview(preview: PreviewState): void {
  if (preview.content?.kind === "image")
    URL.revokeObjectURL(preview.content.url);
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}
