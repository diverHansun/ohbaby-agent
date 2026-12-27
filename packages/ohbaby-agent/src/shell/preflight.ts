import path from "node:path";
import {
  localPaths,
  pathFor,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import { type PathQueries } from "../utils/path-canonicalize.js";
import { resolveSandboxPathArg } from "../sandbox/paths.js";
import type {
  ShellAnalysisResult,
  ShellCommandAnalysis,
} from "./analysis/types.js";

export type ShellKind = "bash" | "zsh" | "sh" | "cmd" | "powershell";
export interface ShellPreflightInput {
  readonly files?: Pick<PathQueries, "targetPath" | "paths">;
  readonly command: string;
  readonly cwd: string;
  readonly shellAnalysis: ShellAnalysisResult;
}
export interface ShellPreflightResult {
  readonly cdTargets: readonly string[];
  readonly resolvedPaths: readonly string[];
}
export class ShellPreflightError extends Error {
  readonly code = "PERMISSION_DENIED";
  constructor(message: string) {
    super(message);
    this.name = "ShellPreflightError";
  }
}
export function detectShellKind(shellPath: string): ShellKind {
  const name = path.win32
    .basename(shellPath)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  if (name === "cmd" || name === "command.com") return "cmd";
  if (name === "powershell" || name === "pwsh") return "powershell";
  if (name === "zsh" || name === "sh") return name;
  return "bash";
}
export function shellArgs(
  shellPath: string,
  command: string,
): readonly string[] {
  const kind = detectShellKind(shellPath);
  if (kind === "cmd") return ["/d", "/s", "/c", command];
  if (kind === "powershell")
    return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command];
  return ["-lc", command];
}
/** Literal facts with an unknown cwd can still protect absolute paths. */
export function resolveAnalyzedPath(
  command: ShellCommandAnalysis,
  target: string,
  cwd: string,
  kind: ShellKind,
  paths: TargetPaths = localPaths,
): string | undefined {
  if (command.cwd === undefined && !pathFor(paths).isAbsolute(target))
    return undefined;
  const workdir =
    command.cwd === undefined
      ? cwd
      : (resolveSandboxPathArg({
          arg: command.cwd,
          workdir: cwd,
          shellKind: kind,
          literal: true,
          paths,
        }) ?? cwd);
  return resolveSandboxPathArg({
    arg: target,
    workdir,
    shellKind: kind,
    literal: true,
    paths,
  });
}
/** POSIX file operations traverse links before "..". cd itself keeps its
 * logical directory. Leave ordinary paths on the normal target lookup. */
export async function physicalShellPath(
  files: Pick<PathQueries, "paths" | "targetPath">,
  cwd: string,
  target: string,
  resolved: string,
): Promise<string> {
  if (files.paths.platform !== "posix" || !/(?:^|\/)\.\.(?:\/|$)/u.test(target))
    return resolved;
  let dir = target.startsWith("/") ? "/" : cwd;
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") {
      dir = path.posix.join(dir, part);
      continue;
    }
    dir = path.posix.dirname(await files.targetPath(dir));
  }
  return dir;
}
export { preflightShellCommand } from "../permission/shell.js";
