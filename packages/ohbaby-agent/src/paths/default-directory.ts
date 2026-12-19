import fs from "node:fs";
import path from "node:path";
import { resolveOhbabyHome, type OhbabyPathOptions } from "./ohbaby-home.js";
import { SCRATCH_DIR } from "./session-storage.js";

export const DEFAULT_DIRECTORY_MODE = 0o700;

/** Real working directory for sessions created without a selected workspace. */
export function resolveDefaultDirectory(
  options: OhbabyPathOptions = {},
): string {
  // Keep the historical on-disk path so existing user files stay in place.
  return path.join(resolveOhbabyHome(options), "workspace", "default");
}

export function canonicalDirectory(directory: string): string {
  try {
    return fs.realpathSync.native(directory);
  } catch {
    return path.resolve(directory);
  }
}

/** Creates the directory when missing; existing contents and modes stay unchanged. */
export async function ensureDefaultDirectory(
  options: OhbabyPathOptions = {},
): Promise<string> {
  const directory = resolveDefaultDirectory(options);
  await fs.promises.mkdir(directory, {
    mode: DEFAULT_DIRECTORY_MODE,
    recursive: true,
  });
  return fs.promises.realpath(directory);
}

export function isDefaultDirectory(
  directory: string,
  options: OhbabyPathOptions = {},
): boolean {
  return (
    canonicalDirectory(directory) ===
    canonicalDirectory(resolveDefaultDirectory(options))
  );
}

/**
 * Returns the canonical default directory when `directory` is inside it.
 * Upward searches (Git root, repository detection) must stop there so a
 * repository in a parent such as $HOME never absorbs the default directory.
 */
export function defaultDirectoryBoundary(
  directory: string,
  options: OhbabyPathOptions = {},
): string | undefined {
  const root = canonicalDirectory(resolveDefaultDirectory(options));
  const relative = path.relative(root, canonicalDirectory(directory));
  return relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
    ? root
    : undefined;
}

/** Only a real scratch directory below this installation's session store is a boundary. */
function sessionScratchBoundary(canonicalCwd: string): string | undefined {
  const sessions = path.join(
    canonicalDirectory(resolveOhbabyHome()),
    "sessions",
  );
  const relative = path.relative(sessions, canonicalCwd);
  const [owner, name] = relative.split(path.sep);
  if (!owner || !/^[A-Za-z0-9_-]{1,128}$/u.test(owner) || !name) return;
  if (path.relative(name, SCRATCH_DIR) !== "") return;
  return path.join(sessions, owner, name);
}

/** Walk physical parents for private directories, including a symlink into a scratch subdirectory. */
export function gitDiscoveryStart(directory: string): {
  cwd: string;
  boundary?: string;
} {
  const physical = canonicalDirectory(directory);
  const boundary =
    sessionScratchBoundary(physical) ?? defaultDirectoryBoundary(physical);
  return boundary ? { cwd: physical, boundary } : { cwd: directory };
}

/** Git does not check a ceiling when starting at that directory; use its parent. */
export function sessionGitEnvironment(
  directory: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const scratch = sessionScratchBoundary(canonicalDirectory(directory));
  if (!scratch) return environment;
  const ceiling = path.dirname(scratch);
  const existing = environment.GIT_CEILING_DIRECTORIES;
  if (existing?.split(path.delimiter).includes(ceiling)) return environment;
  return {
    ...environment,
    GIT_CEILING_DIRECTORIES: existing
      ? ceiling + path.delimiter + existing
      : ceiling,
  };
}

export function isSameCanonicalDirectory(left: string, right: string): boolean {
  return canonicalDirectory(left) === canonicalDirectory(right);
}
