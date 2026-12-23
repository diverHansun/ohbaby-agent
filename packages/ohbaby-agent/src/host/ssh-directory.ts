import type { SshLease } from "../execution/ssh/index.js";
import {
  pathKey,
  pathFor,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import { ExecError, type Fields } from "../execution/remote/protocol.js";

interface DirectoryListing {
  home: string;
  directory: string;
  key: string;
  parent: string | null;
  children: { name: string; directory: string }[];
  skipped: number;
}

// A picker can inspect directories before a workspace exists. Keep this
// surface read-only and out of the tool environment.
export async function sshDirectory(
  lease: SshLease,
  input: string | undefined,
  signal: AbortSignal,
  list: boolean,
): Promise<DirectoryListing> {
  const { client, check, revoked } = lease;
  const { home, platform, caseSensitive } = client.info;
  const paths: TargetPaths = {
    platform: platform === "win32" ? "win32" : "posix",
    home,
    caseSensitive,
  };
  const p = pathFor(paths);
  const path = input === undefined || input === "~" ? home : input;
  if (!p.isAbsolute(path) || path.includes("\0"))
    throw new ExecError("EINVAL", "Invalid remote directory");
  const root = p.parse(path).root;
  const options = { signal, revoked, check };
  const resolved = await client.request(
    "fs.path",
    { root, path, mode: "realpath" },
    options,
  );
  const directory = resolved.path as string;
  const stat = await client.request(
    "fs.stat",
    { root, path: directory },
    options,
  );
  if (stat.kind !== "directory")
    throw new ExecError("ENOTDIR", "Not a directory");
  const children: { directory: string; name: string }[] = [];
  let skipped = 0;
  if (list) {
    const result = await client.request(
      "fs.readdir",
      { root, path: directory },
      {
        ...options,
        onEvent(_kind, data: Fields) {
          for (const entry of data.entries as {
            kind: string;
            name: string;
          }[]) {
            if (entry.kind !== "directory" && entry.kind !== "symlink")
              continue;
            if (
              entry.name === "." ||
              entry.name === ".." ||
              p.basename(entry.name) !== entry.name
            )
              throw new Error("Invalid directory entry");
            children.push({
              name: entry.name,
              directory: p.join(directory, entry.name),
            });
          }
        },
      },
    );
    skipped = Number(result.skipped ?? 0);
    children.sort((a, b) => a.name.localeCompare(b.name));
  }
  check();
  signal.throwIfAborted();
  return {
    home,
    directory,
    key: pathKey(directory, paths),
    parent:
      directory === home || p.dirname(directory) === directory
        ? null
        : p.dirname(directory),
    children,
    skipped,
  };
}
