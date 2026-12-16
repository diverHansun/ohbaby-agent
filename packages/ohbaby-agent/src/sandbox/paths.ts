import {
  pathFor,
  localPaths,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import type { ShellKind } from "../shell/index.js";
import { classifyShellPathPattern } from "../shell/path-patterns.js";
import {
  msysPathToWindowsPath,
  stripMatchingQuotes,
} from "../utils/path-strings.js";

const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const COMMAND_SUBSTITUTION_PATTERN = /`|\$\(|<\(|>\(/u;
const BRACED_HOME_PATTERN = /^\$\{HOME\}(?:[\\/](.*))?$/iu;
const HOME_PATTERN = /^\$HOME(?:[\\/](.*))?$/iu;
const POWERSHELL_HOME_PATTERN = /^\$env:USERPROFILE(?:[\\/](.*))?$/iu;
const CMD_HOME_PATTERN = /^%USERPROFILE%(?:[\\/](.*))?$/iu;

export function resolveSandboxPathArg(input: {
  readonly paths?: TargetPaths;
  readonly arg: string;
  readonly shellKind: ShellKind;
  readonly workdir: string;
  /** Already decoded by the AST; never reinterpret quoting or shell expansion. */
  readonly literal?: boolean;
}): string | undefined {
  const rules = input.paths ?? localPaths;
  const path = pathFor(rules);
  const target = input.literal
    ? input.arg
    : stripMatchingQuotes(input.arg.trim());
  if (
    !target ||
    URL_PATTERN.test(target) ||
    (!input.literal && COMMAND_SUBSTITUTION_PATTERN.test(target))
  ) {
    return undefined;
  }
  if (!input.literal && target === "~") {
    return rules.home;
  }
  if (!input.literal && (target.startsWith("~/") || target.startsWith("~\\"))) {
    return path.resolve(rules.home, target.slice(2));
  }

  if (!input.literal)
    for (const pattern of [
      BRACED_HOME_PATTERN,
      HOME_PATTERN,
      POWERSHELL_HOME_PATTERN,
      CMD_HOME_PATTERN,
    ]) {
      const hit = pattern.exec(target);
      if (hit) return path.resolve(rules.home, hit.at(1) ?? ".");
    }
  if (!input.literal && classifyShellPathPattern(target) === "dynamic") {
    return undefined;
  }

  const msysPath =
    input.shellKind === "bash"
      ? msysPathToWindowsPath(target, rules.platform === "win32")
      : null;
  if (msysPath) {
    return path.resolve(msysPath);
  }

  return path.resolve(input.workdir, target);
}
