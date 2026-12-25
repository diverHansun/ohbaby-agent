import { posix, win32 } from "node:path";
import {
  Ssh,
  SshRequestError,
  remoteScratchPath,
  sshFiles,
  type RemoteSessionWorkspace,
} from "ohbaby-agent";
import {
  FILE_IMAGE_PREVIEW_MAX_BYTES,
  FILE_LIST_MAX_ENTRIES,
  isValidFileName,
  type DirectoryEntry,
  type DirectoryListing,
  type FileRoot,
  type UiSessionFileScope,
} from "ohbaby-sdk";
import { asFileError, errnoCode, fileError } from "./errors.js";
import {
  compareEntries,
  previewBytes,
  type FilePreview,
} from "./file-browser.js";

export interface RemoteFileAccess {
  readonly sessionId?: string;
  readonly remote: RemoteSessionWorkspace;
  readonly check: () => void;
  readonly signal: AbortSignal;
}

/** Scope lookup is passive. Merely selecting a conversation must not log in. */
export function remoteScope({
  remote,
  sessionId,
}: RemoteFileAccess): Pick<
  UiSessionFileScope,
  "remote" | "remotePlatform" | "sessionRootPath"
> {
  const info = Ssh.connections.peekInfo(remote.target);
  return {
    remote: true,
    remotePlatform: info?.platform,
    sessionRootPath: (info && remoteScratchPath(info, sessionId)) ?? "",
  };
}

type Browser = Awaited<ReturnType<typeof sshFiles>>;
async function access<T>(
  { sessionId, remote, signal, check }: RemoteFileAccess,
  root: FileRoot,
  workspace: unknown,
  relative: string,
  read: (browser: Browser, path: string, paths: typeof posix) => Promise<T>,
): Promise<T> {
  let selection: Parameters<typeof sshFiles>[1];
  if (root === "session") {
    if (workspace !== undefined)
      throw fileError(
        "INVALID_FILE_PATH",
        "Session files do not take a workspace",
      );
    if (!sessionId)
      throw fileError("FILE_ACCESS_DENIED", "Drafts have no session files");
    selection = { sessionId };
  } else {
    if (
      workspace !== undefined &&
      (typeof workspace !== "string" || !workspace)
    )
      throw fileError("INVALID_FILE_PATH", "Invalid remote workspace");
    const directory = workspace ?? remote.directories[0]?.path;
    if (!directory)
      throw fileError("WORKSPACE_NOT_BOUND", "Choose a remote directory");
    selection = { workspace: directory };
  }
  check();
  const lease = await Ssh.connections.acquire(remote.target, signal, check);
  try {
    const paths = lease.client.info.platform === "win32" ? win32 : posix;
    const browser = await sshFiles(lease, selection, signal);
    const result = await read(
      browser,
      paths.join(browser.directory, relative),
      paths,
    );
    lease.check();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (
      error instanceof SshRequestError ||
      error instanceof Ssh.SshLoginError ||
      signal.aborted
    )
      throw error;
    const typed = asFileError(error);
    if (typed) throw typed;
    switch (errnoCode(error)) {
      case "UNSUPPORTED":
        if (root !== "session") throw error;
        throw fileError(
          "SESSION_FILES_UNAVAILABLE",
          "This executor does not provide session files",
        );
      case "EINVAL":
        throw fileError("INVALID_FILE_PATH", "Invalid remote path");
      case "VERSION_CONFLICT":
        throw fileError(
          "FILE_SCOPE_CHANGED",
          "The remote file changed while reading",
        );
      case "DISCONNECTED":
        throw new SshRequestError("DISCONNECTED", "Disconnected", "browse");
      default:
        throw new SshRequestError(
          "SSH_OPERATION_FAILED",
          "Could not read the remote path",
          "browse",
        );
    }
  } finally {
    lease.release();
  }
}

export function listRemote(
  input: RemoteFileAccess,
  root: FileRoot,
  workspace: unknown,
  dir: string,
  fileGeneration: string,
): Promise<DirectoryListing> {
  return access(
    input,
    root,
    workspace,
    dir,
    async ({ directory, files }, path, paths) => {
      const read = await files.readdir(path, FILE_LIST_MAX_ENTRIES + 1);
      const entries: DirectoryEntry[] = [];
      for (const item of read) {
        if (!isValidFileName(item.name)) continue;
        const kind = item.isDirectory()
          ? "directory"
          : item.isSymbolicLink()
            ? "symlink"
            : item.isFile()
              ? "file"
              : undefined;
        if (!kind || (root === "session" && kind === "symlink")) continue;
        // Directory enumeration is one request. Metadata is fetched on preview.
        entries.push({
          name: item.name,
          path: dir ? dir + "/" + item.name : item.name,
          kind,
          size: 0,
          modifiedAt: 0,
        });
      }
      entries.sort((a, b) =>
        compareEntries(
          { name: a.name, directory: a.kind === "directory" },
          { name: b.name, directory: b.kind === "directory" },
        ),
      );
      return {
        root,
        dir,
        fileGeneration,
        workspaceBound: input.remote.directories.length > 0,
        ...(root === "workspace" ? { workspace: directory } : {}),
        rootLabel:
          root === "session"
            ? "Session"
            : paths.basename(directory) || directory,
        rootPath: directory,
        entries: entries.slice(0, FILE_LIST_MAX_ENTRIES),
        truncated: read.length > FILE_LIST_MAX_ENTRIES,
      };
    },
  );
}

export function previewRemote(
  input: RemoteFileAccess,
  root: FileRoot,
  workspace: unknown,
  relative: string,
): Promise<{ preview: FilePreview; workspace?: string; relative: string }> {
  return access(
    input,
    root,
    workspace,
    relative,
    async ({ directory, files }, path) => {
      const stats = await files.stat(path);
      if (stats.isDirectory())
        throw fileError("FILE_IS_DIRECTORY", "This path is a directory");
      if (!stats.isFile())
        throw fileError("FILE_ACCESS_DENIED", "Not a regular file");
      const meta = { size: stats.size, modifiedAt: Math.trunc(stats.mtimeMs) };
      const preview: FilePreview =
        stats.size > FILE_IMAGE_PREVIEW_MAX_BYTES
          ? { kind: "too-large", ...meta }
          : previewBytes(
              Buffer.from(
                await files.readBounded({
                  filePath: path,
                  label: "Preview",
                  limit: stats.size,
                  expected: stats.version,
                  signal: input.signal,
                }),
              ),
              meta,
            );
      return {
        preview,
        relative,
        ...(root === "workspace" ? { workspace: directory } : {}),
      };
    },
  );
}
