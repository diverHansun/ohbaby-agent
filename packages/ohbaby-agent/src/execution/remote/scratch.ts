import { posix, win32 } from "node:path";
import { SCRATCH_DIR } from "../../paths/session-storage.js";
import {
  ExecError,
  type ExecClient,
  type ExecInfo,
  type ExecRequestOptions,
} from "./client.js";

/** Never combine a remote account home with local environment settings. */
export function remoteScratchPath(
  info: Pick<ExecInfo, "platform" | "ohbabyHome">,
  ownerId?: string,
): string | undefined {
  if (!info.ohbabyHome || !ownerId || !/^[A-Za-z0-9_-]{1,128}$/u.test(ownerId))
    return;
  const p = info.platform === "win32" ? win32 : posix;
  return p.join(info.ohbabyHome, "sessions", ownerId, SCRATCH_DIR);
}

/** Authorize exactly the owned scratch root. The wider data directory is
 * used only for these fixed creation/verification operations. Normal file
 * requests use the scratch directory itself as their executor boundary. */
export async function ensureRemoteScratch(
  client: Pick<ExecClient, "request" | "info">,
  ownerId: string,
  options: ExecRequestOptions,
): Promise<string> {
  const root = client.info.ohbabyHome;
  const path = remoteScratchPath(client.info, ownerId);
  if (!root || !path)
    throw new ExecError("UNSUPPORTED", "Remote session files unavailable");
  const target = await client.request(
    "fs.path",
    { root, path, mode: "targetPath" },
    options,
  );
  if (target.path !== path)
    throw new ExecError("EACCES", "Session directory was redirected");
  await client.request("fs.mkdir", { root, path, recursive: true }, options);
  const actual = await client.request(
    "fs.path",
    { root, path, mode: "realpath" },
    options,
  );
  if (actual.path !== path)
    throw new ExecError("EACCES", "Session directory was redirected");
  return path;
}
