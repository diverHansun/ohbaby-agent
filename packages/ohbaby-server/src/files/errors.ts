import { FILE_ERROR_CODES, type FileErrorCode } from "ohbaby-sdk";

export type FileErrorStatus = 400 | 403 | 404 | 409 | 413 | 500;

const STATUS: Record<FileErrorCode, FileErrorStatus> = {
  WORKSPACE_NOT_BOUND: 409,
  WORKSPACE_NOT_SELECTED: 409,
  FILE_SCOPE_CHANGED: 409,
  WATCH_REVISION_CONFLICT: 409,
  INVALID_FILE_PATH: 400,
  INVALID_WATCH_REQUEST: 400,
  PATH_OUTSIDE_ROOT: 403,
  FILE_NOT_FOUND: 404,
  FILE_IS_DIRECTORY: 400,
  FILE_ACCESS_DENIED: 403,
  SESSION_FILES_UNAVAILABLE: 409,
  DOWNLOAD_TOO_LARGE: 413,
  WATCH_LIMIT_EXCEEDED: 400,
  OPEN_TARGET_UNAVAILABLE: 400,
  EXTERNAL_OPEN_LOOPBACK_ONLY: 403,
};

/** A typed Files failure; the route maps it to its HTTP status. */
export class FileServiceError extends Error {
  readonly status: FileErrorStatus;

  constructor(
    readonly code: FileErrorCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "FileServiceError";
    this.status = STATUS[code];
  }
}

export function fileError(
  code: FileErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): FileServiceError {
  return new FileServiceError(code, message, details);
}

export function scopeChanged(): FileServiceError {
  return fileError(
    FILE_ERROR_CODES.FILE_SCOPE_CHANGED,
    "The session's Files context has changed",
  );
}

export function errnoCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;
}

/**
 * Maps expected filesystem failures to a typed error. Undefined means the
 * failure is unexpected and the caller rethrows it as a server error.
 */
export function asFileError(error: unknown): FileServiceError | undefined {
  if (error instanceof FileServiceError) return error;
  switch (errnoCode(error)) {
    case "ENOENT":
    case "ENOTDIR":
      return fileError(FILE_ERROR_CODES.FILE_NOT_FOUND, "File not found");
    case "EACCES":
    case "EPERM":
      return fileError(
        FILE_ERROR_CODES.FILE_ACCESS_DENIED,
        "File access denied",
      );
    case "ELOOP":
      return fileError(
        FILE_ERROR_CODES.PATH_OUTSIDE_ROOT,
        "Path is redirected outside its root",
      );
    default:
      return undefined;
  }
}

/** Rethrows a filesystem failure as its typed form when it has one. */
export function rethrowFileError(error: unknown): never {
  throw asFileError(error) ?? error;
}
