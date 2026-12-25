import type {
  DirectoryListing,
  ExternalOpenAppId,
  ExternalOpenCapabilities,
  FileContentResult,
  FileImageMimeType,
  FileRoot,
  FilesSseEvent,
  UiSessionFileScope,
  UiWorkspaceSelection,
  WatchSyncResult,
  WatchTarget,
} from "ohbaby-sdk";

/**
 * What one preview read returns. JSON results come back as the daemon sent
 * them; a raster image becomes an object URL the caller must revoke.
 */
export type FilePreviewContent =
  | FileContentResult
  | {
      readonly kind: "image";
      readonly fileGeneration: string;
      readonly path: string;
      readonly mimeType: FileImageMimeType;
      readonly size: number;
      /** Epoch milliseconds. */
      readonly modifiedAt: number;
      readonly url: string;
    };

/** The host address is only available to single-file operations in Web. */
export type PreviewRoot = FileRoot | "host";

/** One file request under the root session's file generation. */
export interface FileRequest {
  readonly draft?: UiWorkspaceSelection;
  readonly rootSessionId: string;
  readonly fileGeneration: string;
  readonly root: PreviewRoot;
  /** Absolute for `host`, POSIX-relative otherwise. */
  readonly path: string;
  /** The selected folder a `workspace` request reads; absent is the primary one. */
  readonly workspace?: string;
  readonly signal?: AbortSignal;
}

export type DirectoryRequest = FileRequest & { readonly root: FileRoot };

/** The chat binding moved mid-request: the answer belongs to an old view, drop it. */
export class FileBindingChangedError extends Error {
  constructor(during: string) {
    super(`Session binding changed during ${during}`);
    this.name = "FileBindingChangedError";
  }
}

/** The chat's saved folders, and whether this connection still serves it. */
export interface FilesOwner extends UiWorkspaceSelection {
  /** False once the chat left this instance: its binding here is void. */
  readonly here: boolean;
}

/** A completed download, ready to be saved under `filename`. */
export interface FileDownload {
  readonly blob: Blob;
  readonly filename: string;
  readonly fileGeneration: string;
}

/**
 * The Files page's daemon calls (dual-workspace-files dfd-interface §3). Only
 * the root session goes in; the client adds the chat binding. Every session
 * call throws a `DaemonRequestError` (see `http.ts`) on a coded failure, and
 * a `FileBindingChangedError` when the chat binding moved while it was in flight.
 */
export interface SessionFilesApi {
  /** The authoritative Files context; the only read without a generation. */
  scope(
    rootSessionId: string,
    signal?: AbortSignal,
    draft?: UiWorkspaceSelection,
  ): Promise<UiSessionFileScope>;
  /** Asks without the chat binding, so it also answers after a move. */
  owner(rootSessionId: string): Promise<FilesOwner>;
  /** One directory level; `path` is the directory. */
  list(request: DirectoryRequest): Promise<DirectoryListing>;
  /** A preview: text/binary/too-large JSON, or an image object URL. */
  read(request: FileRequest): Promise<FilePreviewContent>;
  /** The whole file, only once its body arrived and the binding still holds. */
  download(request: FileRequest): Promise<FileDownload>;
  /** Replaces this client's watched directories for the session. */
  watch(input: {
    readonly draft?: UiWorkspaceSelection;
    readonly rootSessionId: string;
    readonly fileGeneration: string;
    readonly revision: number;
    readonly watches: readonly WatchTarget[];
    readonly signal?: AbortSignal;
  }): Promise<WatchSyncResult>;
  /** Opens the entry in an editor or reveals it in the file manager. */
  open(
    request: Omit<FileRequest, "signal"> & {
      readonly target: ExternalOpenAppId;
    },
  ): Promise<void>;
  /** Which external apps this machine can open files with (daemon-global). */
  openTargets(signal?: AbortSignal): Promise<ExternalOpenCapabilities>;
  /**
   * Transient `files.changed` / `files.scope-changed` frames from the current
   * connection's SSE stream. Subscribe again when the connection changes.
   */
  subscribe(handler: (event: FilesSseEvent) => void): () => void;
}
