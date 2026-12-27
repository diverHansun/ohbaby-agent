import { createHash } from "node:crypto";
import { access, constants } from "node:fs/promises";
import type { FileInfo } from "../execution/types.js";
import { physicalShellPath } from "../shell/preflight.js";
import { pathFor } from "../utils/path-canonicalize.js";
import type {
  SandboxShellAnalysisPreflightInput,
  ShellProgram,
} from "./types.js";

async function localExecutable(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EACCES")
      return false;
    throw error;
  }
}

// Never start an extra login shell or run the candidate to find it. SSH must
// use its own search path and file metadata, with no host fallback.
// Null means no executable was found. Undefined means the lookup was inconclusive.
export async function resolveProgram(
  files: NonNullable<SandboxShellAnalysisPreflightInput["files"]>,
  index: number,
  program: string,
  cwd: string,
  search?: string,
  executable?: SandboxShellAnalysisPreflightInput["executable"],
): Promise<ShellProgram | null | undefined> {
  const p = pathFor(files.paths);
  if (files.paths.platform === "win32" || !program) return;
  const direct = program.includes("/");
  const dirs = direct ? [cwd] : search?.split(p.delimiter);
  if (
    !dirs?.length ||
    dirs.length > 128 ||
    dirs.some((dir) => !p.isAbsolute(dir))
  )
    return;
  const canExecute = files.id === "local" ? localExecutable : executable;
  if (!canExecute) return;
  for (const dir of dirs) {
    try {
      const candidate = await physicalShellPath(
        files,
        dir,
        program,
        p.resolve(dir, program),
      );
      const info: Partial<FileInfo> = await files.stat(candidate);
      // The shell keeps searching past directories and non-executable files.
      if (info.isDirectory?.()) continue;
      if (!info.isFile?.() || !info.version?.[1] || info.version[1] === "0")
        return;
      if (!(await canExecute(candidate))) continue;
      return {
        index,
        candidate,
        path: await files.targetPath(candidate),
        version: info.version,
        search: direct
          ? undefined
          : createHash("sha256")
              .update(search ?? "")
              .digest("hex"),
      };
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")
      )
        continue;
      return;
    }
  }
  return null;
}
