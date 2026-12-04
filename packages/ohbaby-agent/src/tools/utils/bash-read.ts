import fs from "node:fs/promises";
import path from "node:path";
import type { ToolExecutionContext } from "../../core/tool-scheduler/index.js";
import type { ShellAnalysisResult } from "../../shell/analysis/types.js";
import { resolvePathForExisting } from "./context.js";
import { fileVersion, type FileVersion } from "./file-versions.js";

// Best-effort observation, never a restriction on what bash may execute.
export function simpleReadPath(
  command: string,
  analysis: ShellAnalysisResult,
): string | undefined {
  const item = analysis.commands.at(0);
  if (
    !item ||
    analysis.completeness !== "complete" ||
    analysis.commands.length !== 1 ||
    item.source !== command.trim() ||
    item.danger !== "readonly" ||
    item.hasDynamic ||
    item.pipelineId !== undefined ||
    item.pathArgs.length !== 1
  )
    return;
  const [root, ...args] = item.tokens;
  if (
    command.trim().split(/\s/u, 1)[0]?.toLowerCase() !== item.root ||
    root.toLowerCase() !== item.root
  )
    return;
  const file = args.pop();
  if (
    !file ||
    file !== item.pathArgs[0] ||
    file.startsWith("-") ||
    /[*?[\]{}~]/u.test(file)
  )
    return;
  if (args.at(-1) === "--") args.pop();
  switch (item.root) {
    case "cat":
      if (!args.length || (args.length === 1 && args[0] === "-n")) return file;
      break;
    case "get-content":
      if (!args.length) return file;
      break;
    case "head":
    case "tail":
      if (
        !args.length ||
        /^(-n [1-9]\d*|-[1-9]\d*|--lines=[1-9]\d*)$/u.test(args.join(" "))
      )
        return file;
      break;
    case "grep": {
      const pattern = args.pop();
      if (
        pattern &&
        !pattern.startsWith("-") &&
        args.every((arg) => ["-n", "-i", "-F"].includes(arg))
      )
        return file;
    }
  }
  return undefined;
}

export async function observeShellFile(
  context: ToolExecutionContext,
  cwd: string,
  file: string,
): Promise<{ path: string; version: FileVersion } | undefined> {
  try {
    const target = await resolvePathForExisting(
      context,
      path.resolve(cwd, file),
    );
    const stat = await fs.stat(target, { bigint: true });
    if (stat.isFile()) return { path: target, version: fileVersion(stat) };
  } catch {
    // Running the original shell command remains possible when observation fails.
  }
  return undefined;
}
