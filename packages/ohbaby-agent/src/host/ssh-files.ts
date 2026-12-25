import { posix, win32 } from "node:path";
import { ExecError } from "../execution/remote/client.js";
import { remoteFiles } from "../execution/remote/files.js";
import { ensureRemoteScratch } from "../execution/remote/scratch.js";
import type { SshLease } from "../execution/ssh/index.js";
import type { WorkspaceFiles } from "../execution/types.js";
import { remoteFsId } from "../services/session/remote-binding.js";

interface BrowseRoot {
  readonly directory: string;
  readonly files: Pick<WorkspaceFiles, "readdir" | "stat" | "readBounded">;
}

/** Personal browsing may traverse the entire remote account, but it never
 * registers a workspace or adds a grant to the agent's tool environment. */
export async function sshFiles(
  lease: SshLease,
  selection: { workspace: string } | { sessionId: string },
  signal: AbortSignal,
): Promise<BrowseRoot> {
  const { client, identity, check, revoked } = lease;
  const windows = client.info.platform === "win32";
  const p = windows ? win32 : posix;
  const scratch = "sessionId" in selection;
  const directory = scratch
    ? await ensureRemoteScratch(client, selection.sessionId, {
        signal,
        revoked,
        check,
      })
    : p.normalize(
        selection.workspace === "~" ? client.info.home : selection.workspace,
      );
  if (
    !p.isAbsolute(directory) ||
    directory.includes("\0") ||
    (windows && !/^[a-z]:[\\/]/iu.test(directory))
  )
    throw new ExecError("EINVAL", "Invalid remote directory");
  // A workspace here is a navigation shortcut. Use the remote drive as
  // the browser boundary so links outside a project remain browsable.
  const files = remoteFiles(client, {
    root: scratch ? directory : p.parse(directory).root,
    fsId: remoteFsId(identity),
    check,
    revoked,
    disconnected: signal,
  });
  return {
    directory,
    files: {
      stat: files.stat.bind(files),
      readdir: files.readdir.bind(files),
      readBounded: files.readBounded.bind(files),
    },
  };
}
