import type { CopyTarget } from "./analysis/types.js";
import type { ShellCommandFacts } from "./command-classifier.js";
import { gitGlobalPathArgs, normalizeGitArgs } from "./git-args.js";
import { resolveShellExecutionTarget } from "./interpreters.js";

const PATH_COMMANDS = new Set([
  "cat",
  "copy",
  "del",
  "dir",
  "df",
  "erase",
  "head",
  "less",
  "ls",
  "md",
  "mkdir",
  "more",
  "move",
  "mv",
  "rm",
  "rmdir",
  "tail",
  "tee",
  "touch",
  "type",
  "wc",
  "xcopy",
  "add-content",
  "clear-content",
  "copy-item",
  "get-childitem",
  "get-content",
  "move-item",
  "new-item",
  "rd",
  "remove-item",
  "set-content",
]);
const DIRECTORIES = new Set([
  "cd",
  "chdir",
  "push-location",
  "pushd",
  "set-location",
  "sl",
]);
const DOWNLOADS = new Set([
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-restmethod",
  "invoke-webrequest",
]);
const SCRIPT_PATH_OPTIONS = new Set([
  "--cache-dir",
  "--config",
  "--env-file",
  "--file",
  "--input",
  "--input-dir",
  "--output",
  "--output-dir",
  "--out",
  "--path",
]);
const SEARCH_PATTERN_OPTIONS = new Set([
  "-e",
  "-pattern",
  "--pattern",
  "--regexp",
]);
const SEARCH_VALUE_OPTIONS = new Set([
  "-g",
  "-m",
  "-A",
  "-B",
  "-C",
  "--glob",
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
  "--encoding",
  "--include",
  "--exclude",
]);
const POWERSHELL_VALUE_OPTIONS = new Set([
  "-totalcount",
  "-tail",
  "-encoding",
  "-filter",
  "-include",
  "-exclude",
  "-inputobject",
  "-itemtype",
]);
// Short Git options change meaning by subcommand (commit -C vs diff -C).
const GIT_VALUE_OPTIONS = new Map([
  [
    "commit",
    [
      "-m",
      "--message",
      "-C",
      "-c",
      "--reuse-message",
      "--reedit-message",
      "--author",
      "--date",
    ],
  ],
  ["restore", ["-s", "--source"]],
  ["clone", ["--branch", "-b", "--depth", "--origin", "-o", "-c", "--config"]],
  ["submodule", ["--branch", "-b", "--depth", "--name"]],
  ["worktree", ["-b", "-B"]],
  ["archive", ["--format", "--prefix"]],
  ["log", ["-n", "--max-count", "--author", "--date", "--format"]],
]);
const PATH_OPTIONS = new Set(["-path", "-literalpath"]);
const URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
export interface ShellPathFacts {
  readonly copy?: CopyTarget;
  readonly scriptWrites?: readonly string[];
  readonly gitWrites?: readonly string[];
  readonly gitPathCandidates?: readonly string[];
  readonly incompleteGit?: boolean;
  readonly executedScript?: string;
  readonly inlineEval?: boolean;
  readonly interpreter?: string;
  readonly pathArgs: readonly string[];
  readonly downloadTargets?: readonly string[];
}
function looksLikePath(value: string): boolean {
  return (
    /^(?:\.{1,2}(?:[\\/]|$)|~(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/u.test(value) ||
    /^[\w.-]+[\\/]/u.test(value)
  );
}
// Only model options whose effects on the destination are known. PowerShell
// binds cp to Copy-Item, so do not apply GNU option semantics to that alias.
function copyPaths(
  args: readonly string[],
  powershell: boolean,
): ShellPathFacts {
  const sources: string[] = [];
  let directory: string | undefined;
  let recursive = false;
  let literal = false;
  let incomplete = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (literal || !arg.startsWith("-") || arg === "-") {
      sources.push(arg);
    } else if (powershell) {
      if (/^-recurse$/iu.test(arg)) recursive = true;
      else if (!/^-force$/iu.test(arg)) incomplete = true;
    } else if (arg === "--") {
      literal = true;
    } else if (
      arg === "-t" ||
      arg === "--target-directory" ||
      arg.startsWith("--target-directory=")
    ) {
      if (directory !== undefined) incomplete = true;
      directory = arg.includes("=")
        ? arg.slice(arg.indexOf("=") + 1)
        : args[++i];
      if (!directory) incomplete = true;
    } else if (/^-[rRapfinvLPH]+$/u.test(arg)) {
      recursive ||= /[rRa]/u.test(arg);
    } else if (arg === "--recursive" || arg === "--archive") {
      recursive = true;
    } else if (!["--force", "--no-clobber", "--verbose"].includes(arg)) {
      incomplete = true;
    }
  }
  const target = directory ?? sources.pop();
  const pathArgs = [...sources, ...(target ? [target] : [])].filter(Boolean);
  if (
    incomplete ||
    !target ||
    !sources.length ||
    sources.some((s) => !s) ||
    (powershell && sources.length !== 1)
  )
    return { pathArgs };
  return { pathArgs, copy: { sources, recursive } };
}

/** Recognize arguments here. Git metadata still requires a trusted real program. */
export function explicitToolName(program: string): string | undefined {
  return /^\/(?:bin|usr\/bin|usr\/local\/bin|opt\/homebrew\/bin)\/(git|curl|wget)$/u.exec(
    program,
  )?.[1];
}

// An explicit path is only a candidate. Permission also checks the resolved file.
export function systemQueryName(program: string): string | undefined {
  return /^\/(?:usr\/)?bin\/(ls|df|free|uname|hostname|whoami|uptime|cat|head|tail|wc|pwd)$/u.exec(
    program,
  )?.[1];
}

// Ubuntu's coreutils alternatives retain the individual utility name but
// canonicalize to a separate system installation. Never trust a same-named
// file in an arbitrary directory or a different utility's target.
export function matchesSystemQueryTarget(
  name: string,
  target: string,
): boolean {
  return (
    systemQueryName(target) === name ||
    (/^(?:ls|df|uname|whoami|cat|head|tail|wc|pwd)$/u.test(name) &&
      (target === `/usr/lib/cargo/bin/coreutils/${name}` ||
        target === `/usr/bin/gnu${name}`))
  );
}

/** Command-specific argv semantics only. Shell structure and redirection come from the AST. */
export function extractShellPathFacts(
  command: ShellCommandFacts,
  powershell = false,
): ShellPathFacts {
  const query = systemQueryName(command.tokens[0]);
  const root = query ?? command.root;
  const args = command.tokens.slice(1);
  if (root === "cp") return copyPaths(args, powershell);
  const execution = resolveShellExecutionTarget(command.tokens);
  const paths = new Set<string>();
  const downloads: string[] = [];
  const add = (value: string | undefined): void => {
    if (value && !URL_PATTERN.test(value)) paths.add(value);
  };
  const directScript =
    !query &&
    root !== "git" &&
    !DOWNLOADS.has(root) &&
    looksLikePath(command.tokens[0] ?? "")
      ? command.tokens[0]
      : undefined;
  const scripted = execution.executedScript ?? directScript;
  const scriptWrites = new Set<string>();
  if (scripted || ["pnpm", "npm", "bun", "yarn"].includes(root)) {
    for (let i = execution.scriptTokenIndex ?? 0; i < args.length; i++) {
      const option =
        /^(?:-o|--(?:out|output|output-dir|outputFile|cache-dir))(?:=(.+))?$/u.exec(
          args[i],
        );
      if (!option) continue;
      const value = option.at(1) ?? args[++i];
      if (value && value !== "-") {
        add(value);
        scriptWrites.add(value);
      }
    }
  }
  const gitWrites = new Set<string>();
  const gitPathCandidates = new Set<string>();
  let incompleteGit = false;
  if (root === "git") {
    for (const value of gitGlobalPathArgs(args)) add(value);
    const [verb, ...rest] = normalizeGitArgs(args);
    const write = (value?: string): void => {
      if (!value || URL_PATTERN.test(value) || value === "-") return;
      add(value);
      gitWrites.add(value);
    };
    const known = [
      "add",
      "rm",
      "mv",
      "restore",
      "diff",
      "status",
      "show",
      "--version",
      "ls-files",
      "commit",
      "log",
      "push",
      "branch",
      "tag",
      "worktree",
      "clone",
      "init",
      "archive",
      "format-patch",
      "bundle",
      "apply",
      "config",
      "submodule",
    ];
    if (!known.includes(verb)) {
      incompleteGit = true;
      for (const value of rest) if (looksLikePath(value)) write(value);
    }
    // A patch can name additional destinations inside the file.
    if (verb === "apply") incompleteGit = true;
    const positional: string[] = [];
    const compare = verb === "diff" || verb === "log";
    const explicitPaths = rest.includes("--");
    const noIndex = verb === "diff" && rest.includes("--no-index");
    let literal = false;
    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (!literal && token === "--") {
        literal = true;
        continue;
      }
      if (!literal && token.startsWith("-")) {
        const [name] = token.split("=", 1);
        const inline = token.includes("=")
          ? token.slice(token.indexOf("=") + 1)
          : undefined;
        if (
          ["--output", "--output-directory"].includes(name) ||
          (["archive", "format-patch", "diff"].includes(verb) &&
            name === "-o") ||
          (verb === "config" && ["--file", "-f"].includes(name)) ||
          (verb === "apply" && name === "--directory")
        )
          write(inline ?? rest[++i]);
        else if (
          ["archive", "format-patch", "diff"].includes(verb) &&
          token.startsWith("-o")
        )
          write(token.slice(2));
        else if (verb === "config" && token.startsWith("-f"))
          write(token.slice(2));
        else if (
          name === "--pathspec-from-file" ||
          (verb === "commit" && ["-F", "--file"].includes(name))
        )
          add(inline ?? rest[++i]);
        else if (verb === "commit" && token.startsWith("-F"))
          add(token.slice(2));
        else if (
          inline === undefined &&
          GIT_VALUE_OPTIONS.get(verb)?.includes(name)
        )
          i++;
        continue;
      }
      positional.push(token);
      if (incompleteGit && literal && verb !== "apply") write(token);
      else if (verb === "apply") add(token);
      else if (compare) {
        if (literal || noIndex) add(token);
        else if (!explicitPaths && token) {
          // Explicit paths and globs must survive even when missing.
          if (/(?:^|[\\/])\.|^[~\\/]|^[a-z]:[\\/]|[*?[\]]/iu.test(token))
            add(token);
          else gitPathCandidates.add(token);
        }
      } else if (
        ["add", "rm", "mv", "restore", "status", "ls-files", "commit"].includes(
          verb,
        ) ||
        (["archive", "format-patch"].includes(verb) &&
          (literal || looksLikePath(token)))
      )
        add(token);
    }
    if (verb === "clone") {
      if (looksLikePath(positional[0] ?? "")) add(positional[0]);
      if (positional.length > 1) write(positional.at(-1));
    } else if (verb === "init") write(positional.at(-1));
    else if (verb === "bundle" && positional[0] === "create")
      write(positional[1]);
    else if (verb === "submodule" && positional[0] === "add") {
      if (positional.length > 2) write(positional.at(-1));
    } else if (verb === "worktree" && positional[0] === "add")
      write(positional[1]);
    else if (["worktree", "bundle", "submodule"].includes(verb)) {
      incompleteGit = true;
      for (const value of positional) if (looksLikePath(value)) write(value);
    }
  } else if (DOWNLOADS.has(root)) {
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      const name = token.split("=", 1)[0].toLowerCase();
      if (root === "curl" && (token === "-b" || name === "--cookie")) {
        const value = token.includes("=")
          ? token.slice(token.indexOf("=") + 1)
          : args[++i];
        if (value && !value.includes("=")) add(value);
        continue;
      }
      if (
        (root === "wget" ? token === "-O" : token === "-o") ||
        ["--output", "--output-document", "-outfile"].includes(name)
      ) {
        const value = token.includes("=")
          ? token.slice(token.indexOf("=") + 1)
          : args[++i];
        if (value) {
          add(value);
          downloads.push(value);
        }
      }
    }
  } else if (root === "find") {
    for (const value of args) {
      if (["-H", "-L", "-P"].includes(value)) continue;
      if (value === "!" || value === "(" || value.startsWith("-")) break;
      add(value);
    }
  } else {
    const search = ["grep", "rg", "select-string"].includes(root);
    let hasPattern = root === "rg" && args.includes("--files");
    let skippedMode = false;
    let positional = false;
    const scriptStart = execution.scriptTokenIndex ?? 0;
    for (let i = scripted ? scriptStart : 0; i < args.length; i += 1) {
      const token = args[i];
      if (!token) continue;
      if (token === "--") {
        positional = true;
        continue;
      }
      const name = token.split("=", 1)[0].toLowerCase();
      const inline = token.includes("=")
        ? token.slice(token.indexOf("=") + 1)
        : undefined;
      if (!positional && token.startsWith("-")) {
        if (
          PATH_OPTIONS.has(name) ||
          (scripted && SCRIPT_PATH_OPTIONS.has(name)) ||
          (search && ["-f", "--file"].includes(name))
        ) {
          add(inline ?? args[++i]);
          if (DIRECTORIES.has(root)) break;
        } else if (search && SEARCH_PATTERN_OPTIONS.has(name)) {
          hasPattern = true;
          if (inline === undefined) i += 1;
        } else if (
          (search && SEARCH_VALUE_OPTIONS.has(token.split("=", 1)[0])) ||
          POWERSHELL_VALUE_OPTIONS.has(name) ||
          (["head", "tail"].includes(root) &&
            ["-n", "-c", "--lines", "--bytes"].includes(name))
        ) {
          if (inline === undefined) i += 1;
        }
        continue;
      }
      if (DIRECTORIES.has(root)) {
        if (token !== "-") add(token);
        break;
      }
      if (search && !hasPattern) {
        hasPattern = true;
        continue;
      }
      if ((root === "chmod" || root === "chown") && !skippedMode) {
        skippedMode = true;
        continue;
      }
      if (
        PATH_COMMANDS.has(root) ||
        search ||
        root === "chmod" ||
        root === "chown" ||
        (scripted && looksLikePath(token))
      )
        add(token);
    }
  }
  return {
    ...(scriptWrites.size ? { scriptWrites: [...scriptWrites] } : {}),
    ...(root === "git" ? { gitWrites: [...gitWrites], incompleteGit } : {}),
    ...(gitPathCandidates.size
      ? { gitPathCandidates: [...gitPathCandidates] }
      : {}),
    executedScript: execution.executedScript ?? directScript,
    inlineEval: execution.inlineEval,
    interpreter: execution.interpreter,
    pathArgs: [...paths],
    downloadTargets: downloads,
  };
}
