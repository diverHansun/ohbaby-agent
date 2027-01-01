/**
 * Dual-area Files protocol shared by the daemon and its clients
 * (docs/ohbaby-server/dual-workspace-files/data-model.md).
 *
 * Session Files requests carry the client binding (`runtimeEpoch`,
 * `bindingGeneration`, `x-ohbaby-client-id`) and the opaque `fileGeneration`
 * taken from the session's authoritative metadata. The bootstrap scope route
 * needs only the binding and returns the initial generation.
 *
 * For root "workspace", workspace is a selected absolute directory. Requests
 * without it target the primary directory. Other roots never carry workspace.
 */

export type FileRoot = "workspace" | "session";

/** A file location; `path` is POSIX-relative to its root, `""` is the root. */
export interface FileRef {
  readonly sessionId: string;
  readonly root: FileRoot;
  readonly workspace?: string;
  readonly path: string;
}

export type FileEntryKind = "file" | "directory" | "symlink";

export interface DirectoryEntry {
  readonly name: string;
  /** Relative to the root, `/`-separated. */
  readonly path: string;
  readonly kind: FileEntryKind;
  /** For symlinks: what the link resolves to inside the root. */
  readonly symlinkTargetKind?: "file" | "directory" | "outside" | "broken";
  readonly size: number;
  /** Epoch milliseconds. */
  readonly modifiedAt: number;
}

export interface DirectoryListing {
  readonly root: FileRoot;
  readonly workspace?: string;
  readonly dir: string;
  /** Whether the session is bound to a workspace (drives the switcher). */
  readonly workspaceBound: boolean;
  readonly fileGeneration: string;
  /** Display-only root label and absolute path; never a request input. */
  readonly rootLabel: string;
  readonly rootPath: string;
  readonly entries: readonly DirectoryEntry[];
  readonly truncated: boolean;
}

export type FileImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp";

/**
 * JSON preview bodies. Raster images are served as raw bytes with
 * `Content-Type` plus the size/mtime headers instead of JSON.
 */
export type FileContentResult = {
  readonly fileGeneration: string;
  readonly workspace?: string;
} & (
  | {
      readonly kind: "text";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number;
      readonly text: string;
    }
  | {
      readonly kind: "binary" | "too-large";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number;
    }
);

export interface WatchTarget {
  readonly root: FileRoot;
  readonly workspace?: string;
  readonly dir: string;
}

export interface WatchSyncRequest {
  /** Positive safe integer ordering this client's watch lists. */
  readonly revision: number;
  readonly watches: readonly WatchTarget[];
}

export interface WatchSyncResult {
  /** Accepted watches, including ones waiting to be reinstalled. */
  readonly activeCount: number;
  /** Session scratch roots that do not exist yet; never created by watch. */
  readonly skippedMissing: readonly WatchTarget[];
  /** Entry-level failures only; binding failures reject the whole batch. */
  readonly rejected: readonly (WatchTarget & { readonly code: string })[];
}

export type ExternalOpenAppId = "vscode" | "grok-build" | "reveal";

export interface ExternalOpenCapabilities {
  readonly platform: "darwin" | "win32" | "linux";
  readonly editors: readonly {
    readonly id: "vscode" | "grok-build";
    readonly label: "VS Code" | "Grok Build";
  }[];
  /** Null when no file manager can be launched on this machine. */
  readonly revealLabel: string | null;
}

export type FileOpenRequest = { readonly target: ExternalOpenAppId } & (
  | {
      readonly root: FileRoot;
      readonly workspace?: string;
      readonly path: string;
      readonly absolutePath?: never;
    }
  | {
      /** One regular file, available only when the daemon binds to loopback. */
      readonly absolutePath: string;
      readonly root?: never;
      readonly workspace?: never;
      readonly path?: never;
    }
);

/** Authoritative Files context of one root session. */
export interface UiSessionFileScope {
  readonly remote?: boolean;
  readonly remotePlatform?: "win32" | "linux" | "darwin";
  readonly sessionId: string;
  readonly workspaceBound: boolean;
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly fileGeneration: string;
  /** Absolute scratch path, or "" for drafts and unavailable remote scratch. */
  readonly sessionRootPath: string;
}

/** Where a reopened page should resume a root session's control. */
export interface UiSessionActiveOwner {
  readonly remoteWorkspace?: import("./ssh.js").UiRemoteWorkspace;
  readonly sessionId: string;
  /** The active turn (including one waiting for approval) and its instance. */
  readonly activeRun: {
    readonly runId: string;
    readonly directory: string;
  } | null;
  readonly workingDirectory: string;
  readonly pendingWorkingDirectory?: string;
  /** Instance for the next turn: `pendingWorkingDirectory ?? workingDirectory`. */
  readonly nextDirectory: string;
  readonly unavailableWorkspaceDirectories?: readonly string[];
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly fileGeneration: string;
}

/** Transient SSE frame (no SSE id): a watched directory changed. */
export interface FilesChangedEvent {
  readonly type: "files.changed";
  readonly sessionId: string;
  readonly fileGeneration: string;
  readonly root: FileRoot;
  readonly workspace?: string;
  readonly dir: string;
  readonly timestamp: number;
}

/** Transient SSE frame: the session's Files context moved to a new generation. */
export interface FilesScopeChangedEvent {
  readonly type: "files.scope-changed";
  readonly sessionId: string;
  readonly fileGeneration: string;
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly timestamp: number;
}

export type FilesSseEvent = FilesChangedEvent | FilesScopeChangedEvent;

export const FILE_DRAFT_HEADER = "x-ohbaby-files-draft";
export const FILE_GENERATION_HEADER = "x-ohbaby-file-generation";
/** Selected workspace for raw image/download responses, percent-encoded UTF-8. */
export const FILE_WORKSPACE_HEADER = "x-ohbaby-file-workspace";
export const FILE_SIZE_HEADER = "x-ohbaby-file-size";
export const FILE_MTIME_HEADER = "x-ohbaby-file-mtime";

export const FILE_LIST_MAX_ENTRIES = 2_000;
export const FILE_TEXT_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
export const FILE_IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_DOWNLOAD_MAX_BYTES = 200 * 1024 * 1024;
export const FILE_WATCH_MAX_TARGETS = 64;

export const FILE_ERROR_CODES = {
  WORKSPACE_NOT_BOUND: "WORKSPACE_NOT_BOUND",
  WORKSPACE_NOT_SELECTED: "WORKSPACE_NOT_SELECTED",
  FILE_SCOPE_CHANGED: "FILE_SCOPE_CHANGED",
  WATCH_REVISION_CONFLICT: "WATCH_REVISION_CONFLICT",
  INVALID_FILE_PATH: "INVALID_FILE_PATH",
  INVALID_WATCH_REQUEST: "INVALID_WATCH_REQUEST",
  PATH_OUTSIDE_ROOT: "PATH_OUTSIDE_ROOT",
  FILE_NOT_FOUND: "FILE_NOT_FOUND",
  FILE_IS_DIRECTORY: "FILE_IS_DIRECTORY",
  FILE_ACCESS_DENIED: "FILE_ACCESS_DENIED",
  SESSION_FILES_UNAVAILABLE: "SESSION_FILES_UNAVAILABLE",
  DOWNLOAD_TOO_LARGE: "DOWNLOAD_TOO_LARGE",
  WATCH_LIMIT_EXCEEDED: "WATCH_LIMIT_EXCEEDED",
  OPEN_TARGET_UNAVAILABLE: "OPEN_TARGET_UNAVAILABLE",
  EXTERNAL_OPEN_LOOPBACK_ONLY: "EXTERNAL_OPEN_LOOPBACK_ONLY",
} as const;

export type FileErrorCode =
  (typeof FILE_ERROR_CODES)[keyof typeof FILE_ERROR_CODES];

export function isFileRoot(value: unknown): value is FileRoot {
  return value === "workspace" || value === "session";
}

const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu;

/** Control characters cannot be passed to external applications. */
export function hasFileControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** One protocol path component. The host filesystem determines which names exist. */
export function isValidFileName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes(":") &&
    !hasFileControlCharacter(name) &&
    !name.endsWith(".") &&
    !name.endsWith(" ") &&
    !WINDOWS_RESERVED_NAME.test(name)
  );
}

/**
 * A protocol path: `/`-separated names without a leading `/`, traversal,
 * backslashes, drives, UNC/device prefixes, reserved names or streams.
 * `""` is the root and is accepted only when `allowRoot` is set.
 */
export function isValidFilePath(value: unknown, allowRoot = false): boolean {
  if (typeof value !== "string") return false;
  if (value === "") return allowRoot;
  if (value.length > 4096) return false;
  return value.split("/").every(isValidFileName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parses a transient Files SSE frame; returns undefined for other types. */
export function parseFilesSseEvent(value: unknown): FilesSseEvent | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.sessionId !== "string" ||
    typeof value.fileGeneration !== "string" ||
    typeof value.timestamp !== "number"
  )
    return undefined;
  if (value.type === "files.changed") {
    if (
      !isFileRoot(value.root) ||
      typeof value.dir !== "string" ||
      (value.workspace !== undefined &&
        (value.root !== "workspace" || typeof value.workspace !== "string"))
    )
      return undefined;
    return {
      type: "files.changed",
      sessionId: value.sessionId,
      fileGeneration: value.fileGeneration,
      root: value.root,
      ...(value.workspace === undefined ? {} : { workspace: value.workspace }),
      dir: value.dir,
      timestamp: value.timestamp,
    };
  }
  if (value.type === "files.scope-changed") {
    if (
      value.workspaceDirectory !== null &&
      typeof value.workspaceDirectory !== "string"
    )
      return undefined;
    const additional = value.additionalWorkspaceDirectories;
    if (
      additional !== undefined &&
      (!Array.isArray(additional) ||
        !additional.every((path) => typeof path === "string"))
    )
      return undefined;
    return {
      type: "files.scope-changed",
      sessionId: value.sessionId,
      fileGeneration: value.fileGeneration,
      workspaceDirectory: value.workspaceDirectory,
      ...(additional === undefined
        ? {}
        : { additionalWorkspaceDirectories: additional }),
      timestamp: value.timestamp,
    };
  }
  return undefined;
}
