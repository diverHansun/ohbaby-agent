import {
  pathKey,
  pathFor,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import type { ShellAnalysisResult } from "../shell/analysis/types.js";
import { matchesPattern } from "../utils/index.js";
import { parsePermissionPattern } from "./rule.js";
import type {
  PermissionCall,
  PermissionPatternInput,
  PermissionRule,
} from "./types.js";

function getStringParam(
  params: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim() !== "") {
      return value;
    }
  }
  return undefined;
}

function normalizeSlashes(path: string): string {
  return path.replaceAll("\\", "/");
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

export function bashCommandPattern(
  command: string,
  fallbackName: string,
  shellAnalysis?: ShellAnalysisResult,
): string {
  const normalized = normalizeCommand(command).toLowerCase();
  if (!normalized) return canonicalToolName(fallbackName);
  if (
    shellAnalysis?.completeness === "complete" &&
    shellAnalysis.commands.length === 1
  ) {
    const item = shellAnalysis.commands[0];
    if (item.root === "docker" || item.root === "git") return item.arityKey;
  }
  return normalized;
}

function escapeRegex(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function wildcardToRegex(pattern: string): RegExp {
  let regex = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        regex += ".*";
        index += 1;
      } else {
        regex += "[^:]*";
      }
      continue;
    }
    regex += escapeRegex(char);
  }
  return new RegExp(`^${regex}$`);
}

function globToRegex(pattern: string): RegExp {
  let regex = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        regex += ".*";
        index += 1;
      } else {
        regex += "[^/]*";
      }
      continue;
    }
    regex += escapeRegex(char);
  }
  return new RegExp(`^${regex}$`, "u");
}

// Does the rule match the directory, or can a path starting with directory/
// complete the rule? Consume that fixed prefix with the same * and ** grammar
// as globToRegex, without enumerating the directory or guessing child names.
function intersectsDirectory(pattern: string, directory: string): boolean {
  if (globToRegex(pattern).test(directory)) return true;
  const tokens = pattern.match(/\*\*|[\s\S]/gu) ?? [];
  let positions = new Set([0]);
  for (const char of directory.replace(/\/$/u, "") + "/") {
    const next = new Set<number>();
    for (const i of positions) {
      const token = tokens[i];
      if (token === "*" || token === "**") {
        positions.add(i + 1); // Either wildcard can consume zero characters.
        if (token === "**" || char !== "/") next.add(i);
      } else if (token === char) next.add(i + 1);
    }
    if (!next.size) return false;
    positions = next;
  }
  return positions.size > 0;
}

export function deniesDirectoryRead(
  rule: PermissionRule,
  tool: string,
  directory: string,
  workdir: string,
  fsId = "local",
  paths?: TargetPaths,
): boolean {
  const path = pathFor(paths);
  if (rule.fsId && rule.fsId !== fsId) return false;
  if (
    rule.decision !== "deny" ||
    ![tool, "external_directory_read", "external_directory"].includes(
      canonicalToolName(rule.tool),
    )
  )
    return false;
  if (!rule.pattern?.trim()) return true;
  const pattern = canonicalPath(rule.pattern);
  const target = canonicalPath(directory);
  return (
    intersectsDirectory(pattern, target) ||
    (!path.isAbsolute(pattern) &&
      intersectsDirectory(
        canonicalPath(path.resolve(workdir, pattern)),
        target,
      ))
  );
}

function canonicalToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

function effectiveToolName(call: PermissionCall): string {
  const toolName = canonicalToolName(call.toolName);
  if (
    toolName.startsWith("external_directory") ||
    toolName === "sensitive_path"
  ) {
    return toolName;
  }
  if (toolName === "bash") {
    return "bash";
  }
  if (
    call.category === "skill" ||
    toolName === "skill" ||
    toolName.startsWith("skill_")
  ) {
    return "skill";
  }
  return toolName;
}

function canonicalPath(input: string): string {
  return normalizeSlashes(input).trim().toLowerCase();
}

function commandParam(params: Record<string, unknown>): string | undefined {
  return getStringParam(params, ["command"])?.toLowerCase();
}

function pathParam(params: Record<string, unknown>): string | undefined {
  return getStringParam(params, ["file_path", "filePath", "path"]);
}

export function generatePermissionPattern(
  input: PermissionPatternInput,
): string {
  if (input.type === "tool") {
    const name = canonicalToolName(input.name);
    if (name === "edit" || name === "write") {
      const filePath = getStringParam(input.params, [
        "file_path",
        "filePath",
        "path",
      ]);
      const dir = filePath;
      if (dir) {
        return `${name}(${dir})`;
      }
    }
    return name;
  }

  if (input.type === "bash") {
    const command = getStringParam(input.params, ["command"]) ?? input.name;
    const pattern =
      input.shellAnalysis?.completeness === "complete"
        ? bashCommandPattern(command, input.name, input.shellAnalysis)
        : command;
    return `bash(${pattern || canonicalToolName(input.name)})`;
  }

  if (input.type === "skill") {
    return `skill(${canonicalToolName(input.name)})`;
  }

  if (input.type === "external_directory") {
    const explicitPattern = getStringParam(input.params, ["pattern"]);
    if (explicitPattern) {
      return `${canonicalToolName(input.name)}(${canonicalPath(explicitPattern)})`;
    }
    const externalPath = pathParam(input.params);
    if (externalPath) {
      const dir = externalPath;
      return `${canonicalToolName(input.name)}(${dir})`;
    }
    return `external_directory(${canonicalToolName(input.name)})`;
  }

  const explicitPattern = getStringParam(input.params, ["pattern"]);
  if (explicitPattern) {
    return `sensitive_path(${canonicalPath(explicitPattern)})`;
  }
  const sensitivePath = pathParam(input.params);
  if (sensitivePath) {
    return `sensitive_path(${canonicalPath(sensitivePath)})`;
  }
  return `sensitive_path(${canonicalToolName(input.name)})`;
}

export function isRememberablePermissionPattern(pattern: string): boolean {
  try {
    const parsed = parsePermissionPattern(pattern);
    return !(
      (parsed.tool === "edit" || parsed.tool === "write") &&
      !parsed.pattern
    );
  } catch {
    return false;
  }
}

export function inferPermissionType(
  toolName: string,
  _params: Record<string, unknown>,
): PermissionPatternInput["type"] {
  if (toolName === "bash") {
    return "bash";
  }
  if (toolName.startsWith("external_directory")) return "external_directory";
  if (toolName === "sensitive_path") return "sensitive_path";
  if (toolName === "skill") {
    return "skill";
  }
  return "tool";
}

export function findMatchingPermissionPattern(
  pattern: string,
  approved: ReadonlySet<string>,
): string | undefined {
  if (approved.has(pattern)) {
    return pattern;
  }
  for (const approvedPattern of approved) {
    if (wildcardToRegex(approvedPattern).test(pattern)) {
      return approvedPattern;
    }
  }
  return undefined;
}

export function matchPermissionPattern(
  pattern: string,
  approved: ReadonlySet<string>,
): boolean {
  return findMatchingPermissionPattern(pattern, approved) !== undefined;
}

export function matchesPermissionRule(
  call: PermissionCall,
  rule: PermissionRule,
): boolean {
  if (
    (rule.decision === "allow" || rule.fsId) &&
    (rule.fsId ?? "local") !== (call.fsId ?? "local")
  )
    return false;
  const toolName = effectiveToolName(call);
  const ruleTool = canonicalToolName(rule.tool);
  if (
    toolName !== ruleTool &&
    !(
      rule.decision === "deny" &&
      (canonicalToolName(call.toolName) === ruleTool ||
        (ruleTool === "external_directory" &&
          toolName.startsWith("external_directory_")))
    )
  ) {
    return false;
  }
  if (!rule.pattern || rule.pattern.trim() === "") {
    return true;
  }

  const pattern = rule.pattern.trim().toLowerCase();
  if (toolName === "bash") {
    const command = commandParam(call.params);
    if (!command) {
      return false;
    }
    const arityPattern = bashCommandPattern(
      command,
      call.toolName,
      call.shellAnalysis,
    );
    if (
      rule.decision === "allow" &&
      (call.shellAnalysis?.commands.length ?? 0) > 1
    ) {
      return pattern === arityPattern;
    }
    return pattern === arityPattern || matchesPattern(arityPattern, pattern);
  }
  if (toolName === "skill") {
    const skillName = getStringParam(call.params, ["name"])?.toLowerCase();
    return skillName ? matchesPattern(skillName, pattern) : false;
  }

  const path = pathParam(call.params);
  const matchesPath = globToRegex(
    rule.decision === "deny" ? normalizeSlashes(pattern) : pattern,
  );
  if (path && matchesPath.test(canonicalPath(path))) return true;
  // Denies cover both the spelling supplied by the caller and the resolved target.
  return (
    rule.decision === "deny" &&
    call.resolvedPath !== undefined &&
    matchesPath.test(canonicalPath(call.resolvedPath))
  );
}

export function fileGrantKey(
  tool: string,
  fsId: string,
  operation: string,
  realpath: string,
  paths: TargetPaths,
  scope: Pick<import("../sandbox/facts.js").BoundaryFacts, "cwd" | "grants">,
): string {
  return JSON.stringify([
    tool,
    fsId,
    paths.platform,
    paths.caseSensitive,
    operation,
    pathKey(realpath, paths),
    pathKey(scope.cwd, paths),
    scope.grants,
  ]);
}

/** Backend-only identity. Never parsed from the display pattern. */
export function exactGrantKey(
  tool: string,
  facts:
    | Pick<
        import("../sandbox/facts.js").BoundaryFacts,
        | "fsId"
        | "cwd"
        | "operations"
        | "git"
        | "complete"
        | "grants"
        | "programs"
        | "shellPath"
      >
    | undefined,
  paths: TargetPaths,
  command?: string,
  commandCwd?: string,
): string | undefined {
  if (
    !facts?.fsId ||
    !facts.complete ||
    !facts.cwd ||
    facts.operations.some(
      (o) =>
        o.fsId !== facts.fsId ||
        !o.realpath ||
        o.sensitive.length ||
        o.restrictions.length,
    )
  )
    return;
  if (!command) {
    if (facts.operations.length !== 1) return;
    const op = facts.operations[0];
    // Directory creation is a separate side effect. Withhold the key before
    // either the evaluator or the manager can match a remembered file.
    if (op.missingParents.length) return;
    return fileGrantKey(
      tool,
      facts.fsId,
      op.operation,
      op.realpath,
      paths,
      facts,
    );
  }
  if (!facts.operations.length) return;
  return JSON.stringify([
    tool,
    facts.fsId,
    paths.platform,
    paths.caseSensitive,
    pathKey(commandCwd ?? facts.cwd, paths),
    command,
    facts.operations.map((o) => [
      o.operation,
      pathKey(o.realpath, paths),
      command && pathKey(o.cwd, paths),
    ]),
    facts.git,
    facts.grants,
    facts.shellPath,
    facts.programs,
  ]);
}
