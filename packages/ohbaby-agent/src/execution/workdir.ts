import { pathFor, type PathQueries } from "../utils/path-canonicalize.js";

export function requireFilesystemIdentity(
  files: Partial<PathQueries> | undefined,
): void {
  if (!files?.id || !files.paths)
    throw new Error("Missing filesystem identity or path rules");
}

export async function verifyWorkdir(
  value: string,
  files: PathQueries,
): Promise<string> {
  requireFilesystemIdentity(files);
  const path = pathFor(files.paths);
  if (files.id !== "local" && !path.isAbsolute(value))
    throw new Error("Target workdir must be absolute");
  const cwd = await files.realpath(path.resolve(value));
  if (!(await files.stat(cwd)).isDirectory())
    throw new Error("Target workdir is not a directory");
  return cwd;
}
