import { createRequire } from "node:module";
import path from "node:path";
import {
  localPaths,
  pathFor,
  type TargetPaths,
} from "../../utils/path-canonicalize.js";
import { fileURLToPath } from "node:url";
declare const OHBABY_SHELL_GRAMMAR_ASSETS: string | undefined;
import { Parser, Language, type Node } from "web-tree-sitter";
import { classifyShellCommandDetail } from "../command-classifier.js";
import { packageManager } from "../interpreters.js";
import { normalizeGitArgs, safeGitMetadata } from "../git-args.js";
import {
  explicitToolName,
  extractShellPathFacts,
  systemQueryName,
} from "../path-args.js";
import type { ShellKind } from "../preflight.js";
import { computeShellArityKey } from "./arity.js";
import type { ShellAnalysisResult, ShellCommandAnalysis } from "./types.js";

const require = createRequire(import.meta.url);
let initialized: Promise<void> | undefined;
const languages: Partial<Record<"bash" | "powershell", Promise<Language>>> = {};
async function loadLanguage(kind: "bash" | "powershell"): Promise<Language> {
  try {
    initialized ??= Parser.init();
    await initialized;
    const asset =
      typeof OHBABY_SHELL_GRAMMAR_ASSETS === "undefined"
        ? require.resolve(`tree-sitter-${kind}/tree-sitter-${kind}.wasm`)
        : fileURLToPath(
            new URL(
              `${OHBABY_SHELL_GRAMMAR_ASSETS}tree-sitter-${kind}.wasm`,
              import.meta.url,
            ),
          );
    languages[kind] ??= Language.load(asset);
    return await languages[kind];
  } catch (cause) {
    throw new Error(
      `Shell analysis unavailable: ${kind} parser/WASM could not load. Reinstall application dependencies.`,
      { cause },
    );
  }
}
const DYNAMIC_NODES = new Set([
  "simple_expansion",
  "expansion",
  "command_substitution",
  "process_substitution",
  "arithmetic_expansion",
  "variable",
  "sub_expression",
]);
const DIRECTORY_COMMANDS = new Set([
  "cd",
  "chdir",
  "push-location",
  "pushd",
  "set-location",
  "sl",
]);
const WRAPPERS = new Set(["env", "sudo", "command", "nohup", "exec", "time"]);
const WRAPPER_VALUE_OPTIONS = new Set([
  "-u",
  "-g",
  "-h",
  "-p",
  "-C",
  "--unset",
  "--user",
  "--group",
  "--host",
  "--chdir",
]);
const CONTAINERS = new Set([
  "program",
  "statement_list",
  "list",
  "redirected_statement",
  "command_elements",
  "pipeline_chain",
  "empty_statement",
  "comment",
]);
function namedChildren(node: Node | null | undefined): Node[] {
  return (
    node?.namedChildren.filter((child): child is Node => child !== null) ?? []
  );
}
function children(node: Node): Node[] {
  return node.children.filter((child): child is Node => child !== null);
}
function hasDynamic(node: Node): boolean {
  return DYNAMIC_NODES.has(node.type) || namedChildren(node).some(hasDynamic);
}
function decodePosix(value: string, quoted: boolean): string {
  let output = "";
  for (let i = 0; i < value.length; i += 1) {
    const character = value[i];
    if (character !== "\\" || i + 1 === value.length) {
      output += character;
      continue;
    }
    const next = value[i + 1];
    if (next === "\n") {
      i += 1;
      continue;
    }
    if (!quoted || '\\$`"'.includes(next)) {
      output += next;
      i += 1;
    } else output += character;
  }
  return output;
}
/** Decode only AST-proven literal values; never evaluate shell expressions. */
function literal(
  node: Node,
  kind: ShellKind,
  rules: TargetPaths,
): string | undefined {
  if (hasDynamic(node) || node.hasError || node.isMissing) return undefined;
  const value = node.text;
  if (kind === "powershell") {
    if (node.type === "verbatim_string_characters")
      return value.slice(1, -1).replaceAll("''", "'");
    if (node.type === "expandable_string_literal")
      return value
        .slice(1, -1)
        .replace(
          /`(.)/gu,
          (_match, character: string) =>
            ({ n: "\n", r: "\r", t: "\t", "0": "\0" })[character] ?? character,
        );
    if (
      [
        "command_name",
        "generic_token",
        "command_parameter",
        "decimal_integer_literal",
      ].includes(node.type)
    )
      return value.replace(
        /`(.)/gu,
        (_match, character: string) =>
          ({ n: "\n", r: "\r", t: "\t", "0": "\0" })[character] ?? character,
      );
    if (node.namedChildCount === 1)
      return literal(namedChildren(node)[0], kind, rules);
    return undefined;
  }
  if (node.type === "raw_string") return value.slice(1, -1);
  // The Bash grammar does not represent every zsh parameter expansion.
  if (
    kind === "zsh" &&
    (node.type === "word" || node.type === "string") &&
    /[$`]/u.test(value)
  )
    return undefined;
  if (node.type === "string") return decodePosix(value.slice(1, -1), true);
  if (node.type === "word" && value.startsWith("~")) {
    if (value === "~") return rules.home;
    if (!value.startsWith("~/")) return undefined;
    return pathFor(rules).join(rules.home, decodePosix(value.slice(2), false));
  }
  if (node.type === "word" || node.type === "number")
    return decodePosix(value, false);
  if (node.type === "concatenation") {
    const fragments = namedChildren(node);
    if (
      fragments.some(
        (part) => part.type === "word" && part.text.startsWith("~"),
      )
    )
      return undefined;
    const parts = fragments.map((child) => literal(child, kind, rules));
    return parts.every((part) => part !== undefined)
      ? parts.join("")
      : undefined;
  }
  if (node.type === "command_name" && node.namedChildCount === 1)
    return literal(namedChildren(node)[0], kind, rules);
  return undefined;
}
function unwrap(tokens: readonly string[]): {
  tokens: readonly string[];
  sudo: boolean;
  cwdUnknown: boolean;
} {
  let index = 0;
  let sudo = false;
  let cwdUnknown = false;
  while (WRAPPERS.has(tokens[index]?.toLowerCase())) {
    const wrapper = tokens[index].toLowerCase();
    sudo ||= wrapper === "sudo";
    index += 1;
    while (index < tokens.length) {
      const token = tokens[index];
      if (token === "--") {
        index += 1;
        break;
      }
      if (/^[A-Za-z_][\w]*=/u.test(token)) {
        index += 1;
        continue;
      }
      if (!token.startsWith("-")) break;
      if (
        wrapper === "env" &&
        (token === "-C" ||
          token.startsWith("-C") ||
          token === "--chdir" ||
          token.startsWith("--chdir="))
      )
        cwdUnknown = true;
      index += WRAPPER_VALUE_OPTIONS.has(token) ? 2 : 1;
    }
  }
  return { tokens: tokens.slice(index), sudo, cwdUnknown };
}
function changeDirectory(
  cwd: string | undefined,
  target: string,
  powershell: boolean,
): string | undefined {
  if (path.win32.isAbsolute(target) && /^[A-Za-z]:|^\\\\/u.test(target))
    return path.win32.normalize(target);
  if (target.startsWith("/") || (powershell && target.startsWith("~")))
    return target;
  return cwd === undefined
    ? undefined
    : path.posix.normalize(path.posix.join(cwd, target));
}
// Check the original tree before relying on normalized argv (which strips wrappers).
function isSimpleShellSyntax(node: Node): boolean {
  if (node.type === "redirected_statement" && !node.childForFieldName("body"))
    return false;
  switch (node.type) {
    case "program":
      return node.childCount === 1;
    case "pipeline":
      return children(node).every(
        (child) => child.isNamed || child.type === "|",
      );
    case "list":
      return node.childCount === 3 && node.child(1)?.type === "&&";
    case "redirected_statement":
    case "command":
      return node.children.every((child, i) => {
        if (!child) return false;
        switch (node.fieldNameForChild(i)) {
          case "body":
            return true;
          case "name":
            return !/\/\.\.(?:\/|['"]?$)/u.test(child.text);
          case "argument":
            // Internal parent segments can depend on intermediate symlinks.
            if (/\/\.\.(?:\/|['"]?$)/u.test(child.text)) return false;
            // The POSIX shell can expand words even when the Bash grammar calls them literal.
            return (
              child.type === "raw_string" ||
              child.type === "string" ||
              /^[\p{L}\p{N}._/+~:=,@-]+$/u.test(child.text) ||
              /^HEAD@\{\d+\}$/u.test(child.text)
            );
          case "redirect": {
            if (child.type !== "file_redirect") return false;
            if (/^\d*[<>]&[ \t]*(?:\d+|-)$/u.test(child.text)) return true;
            const dest = child.childForFieldName("destination");
            return (
              !!dest &&
              /^(?:\d*(?:>>?|>\||<)|&>>?)[ \t]*$/u.test(
                child.text.slice(0, dest.startIndex - child.startIndex),
              ) &&
              !/\/\.\.(?:\/|['"]?$)/u.test(dest.text) &&
              (dest.type === "raw_string" ||
                dest.type === "string" ||
                /^[\p{L}\p{N}._/+~-]+$/u.test(dest.text))
            );
          }
          default:
            return false;
        }
      });
    default:
      return false;
  }
}

interface WalkContext {
  lastDirectoryChange?: number;
  cwd: string | undefined;
  conditional: boolean;
  pipelineId?: number;
}
export async function analyzeShellCommand(
  command: string,
  shellKind: ShellKind,
  workdir?: string,
  rules: TargetPaths = localPaths,
): Promise<ShellAnalysisResult> {
  if (shellKind === "cmd")
    return {
      shellKind,
      workdir,
      simpleSyntax: false,
      commands: [],
      completeness: "incomplete",
      incompleteReasons: ["cmd has no reliable grammar."],
    };
  const powershell = shellKind === "powershell";
  const language = await loadLanguage(powershell ? "powershell" : "bash");
  const parser = new Parser();
  const commands: ShellCommandAnalysis[] = [];
  const reasons = new Set<string>();
  let pipelineId = 0;
  let simpleSyntax = !powershell && !/[^\S \t\n]|\\/u.test(command);
  try {
    parser.setLanguage(language);
    const tree = parser.parse(command);
    if (!tree)
      throw new Error(
        "Shell analysis unavailable: parser returned no syntax tree.",
      );
    try {
      if (tree.rootNode.hasError)
        reasons.add("Parser recovered unsupported or incomplete syntax.");
      function walk(
        node: Node,
        context: WalkContext,
        redirects: readonly Node[] = [],
      ): void {
        simpleSyntax &&= isSimpleShellSyntax(node);
        if (node.type === "list") {
          const or = children(node).some((child) => child.text === "||");
          if (or)
            reasons.add("OR control flow makes directory changes uncertain.");
          const nested = { ...context, conditional: context.conditional || or };
          // A redirect can make an && list the first child of a pipeline.
          // Only the last command in that list feeds the pipe.
          const steps = namedChildren(node);
          for (const [i, child] of steps.entries()) {
            const last = i === steps.length - 1;
            if (
              !last &&
              (node.parent?.type === "pipeline" ||
                (node.parent?.type === "redirected_statement" &&
                  node.parent.parent?.type === "pipeline"))
            )
              nested.pipelineId = undefined;
            else nested.pipelineId = context.pipelineId;
            walk(child, nested, last ? redirects : []);
          }
          context.lastDirectoryChange = nested.lastDirectoryChange;
          context.cwd = nested.conditional ? undefined : nested.cwd;
          return;
        }
        if (
          node.type === "pipeline" ||
          (powershell && node.type === "pipeline_chain")
        ) {
          if (
            powershell &&
            node.descendantsOfType("pipeline_chain_tail").length
          ) {
            reasons.add("PowerShell conditional pipeline is incomplete.");
            const nested = { ...context, conditional: true };
            for (const [i, child] of namedChildren(node).entries())
              walk(
                child,
                nested,
                i === namedChildren(node).length - 1 ? redirects : [],
              );
            context.cwd = undefined;
            return;
          }
          const piped = powershell
            ? children(node).some((child) => child.text === "|")
            : namedChildren(node).length > 1;
          const nested = {
            ...context,
            pipelineId: piped ? ++pipelineId : context.pipelineId,
          };
          for (const [i, child] of namedChildren(node).entries())
            walk(
              child,
              nested,
              i === namedChildren(node).length - 1 ? redirects : [],
            );
          if (
            piped &&
            commands.some(
              (item) => item.pipelineId === nested.pipelineId && item.cdTarget,
            )
          ) {
            reasons.add("Directory change in a pipeline.");
            context.cwd = undefined;
          } else {
            context.cwd = nested.cwd;
            context.lastDirectoryChange = nested.lastDirectoryChange;
          }
          return;
        }
        if (node.type === "redirected_statement") {
          const body = node.childForFieldName("body");
          if (!body) {
            reasons.add("Redirection without a command is incomplete.");
            return;
          }
          walk(
            body,
            context,
            node
              .childrenForFieldName("redirect")
              .filter((child): child is Node => child !== null),
          );
          return;
        }
        if (node.type === "command") {
          const name =
            node.childForFieldName(powershell ? "command_name" : "name") ??
            namedChildren(node).find(
              (child) => child.type === "command_name_expr",
            );
          if (!name) {
            reasons.add("Command name cannot be determined.");
            return;
          }
          const argumentNodes = powershell
            ? namedChildren(node.childForFieldName("command_elements")).filter(
                (child) =>
                  child.type !== "command_argument_sep" &&
                  child.type !== "redirection",
              )
            : node
                .childrenForFieldName("argument")
                .filter((child): child is Node => child !== null);
          const nodes = [name, ...argumentNodes];
          const values: (string | undefined)[] = [];
          const rawTokens: string[] = [];
          for (let i = 0; i < nodes.length; i += 1) {
            const value = literal(nodes[i], shellKind, rules);
            const gap =
              i > 0
                ? command.slice(nodes[i - 1].endIndex, nodes[i].startIndex)
                : "";
            if (!powershell && i > 0 && /^(?:\\\r?\n)+$/u.test(gap)) {
              const previous = values.at(-1);
              values[values.length - 1] =
                previous === undefined || value === undefined
                  ? undefined
                  : previous + value;
              rawTokens[rawTokens.length - 1] += value ?? nodes[i].text;
            } else {
              values.push(value);
              rawTokens.push(value ?? nodes[i].text);
            }
          }
          const dynamic =
            hasDynamic(node) ||
            values.some((value) => value === undefined) ||
            (shellKind === "zsh" && nodes.some((n) => n.text.startsWith("=")));
          if (dynamic)
            reasons.add("Command or argument uses dynamic expansion.");

          const effective = unwrap(rawTokens);
          const safe = unwrap(values.map((value) => value ?? ""));
          const rawRoot = (effective.tokens[0] ?? "")
            .toLowerCase()
            .replace(/\.exe$/u, "");
          const program = effective.tokens.at(0) ?? "";
          const literalPath = program.startsWith("/") && name.text === program;
          simpleSyntax &&=
            literalPath || (name.text === rawRoot && name.text === program);
          const root =
            explicitToolName(program) ?? packageManager(program) ?? rawRoot;
          if (values[0] === undefined || !root)
            reasons.add("Command name cannot be determined.");
          const commandCwd = effective.cwdUnknown ? undefined : context.cwd;
          if (effective.cwdUnknown)
            reasons.add("Wrapper changes the execution cwd.");
          const { gitWrites, scriptWrites, copy, ...facts } =
            extractShellPathFacts(
              {
                root,
                tokens: safe.tokens,
              },
              powershell,
            );
          if (root === "cp" && !copy)
            reasons.add("Copy options or targets cannot be determined.");
          const paths = [...facts.pathArgs];
          const operations: {
            original: string;
            operation: import("./types.js").ShellPathOperation;
            redirect?: boolean;
            copy?: typeof copy;
          }[] = paths.map((original, index) => ({
            original,
            ...(copy && index === paths.length - 1 ? { copy } : {}),
            operation:
              original === facts.executedScript
                ? "execute"
                : scriptWrites?.includes(original) ||
                    gitWrites?.includes(original) ||
                    facts.downloadTargets?.includes(original) ||
                    [
                      "tee",
                      "touch",
                      "rm",
                      "rmdir",
                      "mkdir",
                      "mv",
                      "move",
                      "chmod",
                      "chown",
                      "set-content",
                      "add-content",
                      "remove-item",
                      "new-item",
                    ].includes(root) ||
                    (["cp", "copy", "copy-item"].includes(root) &&
                      index === paths.length - 1)
                  ? "write"
                  : "read",
          }));
          if (
            facts.executedScript &&
            scriptWrites?.includes(facts.executedScript)
          )
            operations.push({
              original: facts.executedScript,
              operation: "write",
            });
          const query = systemQueryName(effective.tokens[0]);
          if (query)
            operations.push({
              original: effective.tokens[0],
              operation: "read",
            });
          if (
            (query ?? root) === "pwd" ||
            (["ls", "df", "find", "rg", "grep"].includes(query ?? root) &&
              !paths.length)
          )
            operations.push({ original: ".", operation: "read" });
          if (facts.executedScript && !paths.includes(facts.executedScript))
            operations.unshift({
              original: facts.executedScript,
              operation: "execute",
            });
          if (["pnpm", "npm", "yarn", "bun"].includes(root))
            operations.push({ original: "package.json", operation: "execute" });
          if (facts.interpreter) {
            for (
              let i = 1;
              i < safe.tokens.length && safe.tokens[i] !== facts.executedScript;
              i++
            ) {
              const option =
                /^(?:-r|--require|--import|--loader|--experimental-loader|--rcfile|--init-file)(?:=(.+))?$/u.exec(
                  safe.tokens[i],
                );
              if (!option) continue;
              const entry = option.at(1) ?? safe.tokens[++i];
              if (entry && /^(?:\.{1,2}\/|\/)/u.test(entry))
                operations.push({ original: entry, operation: "execute" });
              reasons.add("Interpreter can load another script.");
            }
          }
          const gitEnvironment: Record<string, string> = {};
          if (root === "git") {
            const assignments = [
              ...namedChildren(node)
                .filter((n) => n.type === "variable_assignment")
                .map((n) => n.text),
              ...rawTokens.slice(0, rawTokens.length - effective.tokens.length),
            ];
            for (const value of assignments) {
              const match = /^(GIT_\w+|HOME|XDG_CONFIG_HOME)=(.*)$/u.exec(
                value,
              );
              if (match)
                gitEnvironment[match[1]] = match[2].replace(
                  /^(['"])(.*)\1$/u,
                  "$2",
                );
            }
            const args = effective.tokens.slice(1);
            const globals = args.slice(
              0,
              args.length - normalizeGitArgs(args).length,
            );
            if (!safeGitMetadata(globals, gitEnvironment))
              reasons.add("Unsafe Git metadata selectors.");
            if (facts.incompleteGit)
              reasons.add("Git path effects cannot be determined.");
          }

          const redirectNodes = [
            ...redirects,
            ...node
              .childrenForFieldName("redirect")
              .filter((child): child is Node => child !== null),
            ...(powershell
              ? namedChildren(
                  node.childForFieldName("command_elements"),
                ).filter((child) => child.type === "redirection")
              : []),
          ];
          let writesFiles = !!gitWrites?.length;
          for (const redirect of redirectNodes) {
            if (redirect.type === "heredoc_redirect") {
              if (hasDynamic(redirect))
                reasons.add("Heredoc uses dynamic expansion.");
              continue;
            }
            if (redirect.childrenForFieldName("destination").length > 1) {
              reasons.add(
                "Arguments after redirection cannot be separated reliably.",
              );
            }
            const destination =
              redirect.childForFieldName("destination") ??
              namedChildren(redirect).find(
                (child) => child.type === "redirected_file_name",
              );
            const targetNode =
              destination?.type === "redirected_file_name"
                ? namedChildren(destination).find(
                    (child) => child.type !== "command_argument_sep",
                  )
                : destination;
            const target = targetNode
              ? literal(targetNode, shellKind, rules)
              : undefined;
            const operator = children(redirect).find(
              (child) => !child.isNamed,
            )?.text;
            if (
              shellKind === "sh" &&
              (operator === "&>" || operator === "&>>")
            ) {
              reasons.add("Combined output redirection is not portable in sh.");
            }
            if (!powershell && operator) {
              if (
                (operator === ">&" || operator === "<&") &&
                target !== undefined &&
                /^(?:\d+|-)$/u.test(target)
              )
                continue;
              if (
                [">", ">>", ">|", "&>", "&>>"].includes(operator) &&
                target === "/dev/null"
              )
                continue;
            }
            writesFiles ||=
              children(redirect).some((child) =>
                /^(?:\d*|&)>/u.test(child.text),
              ) ||
              (redirect.type === "redirection" &&
                namedChildren(redirect).some(
                  (child) =>
                    child.type === "file_redirection_operator" &&
                    child.text.includes(">"),
                ));
            if (target !== undefined) {
              paths.push(target);
              operations.push({
                original: target,
                redirect: true,
                operation: redirect.text.includes(">") ? "write" : "read",
              });
            } else if (targetNode)
              reasons.add("Redirection destination is dynamic.");
          }
          if (
            commandCwd === undefined &&
            paths.some(
              (target) =>
                !path.isAbsolute(target) && !path.win32.isAbsolute(target),
            )
          )
            reasons.add("Relative path has an unknown cwd.");
          if (paths.some((target) => /[*?[\]{}]/u.test(target)))
            reasons.add("Path uses wildcard expansion.");
          if (facts.inlineEval)
            reasons.add("Nested interpreter evaluation is incomplete.");
          const cdTarget = DIRECTORY_COMMANDS.has(root) ? paths[0] : undefined;
          if (
            DIRECTORY_COMMANDS.has(root) &&
            (!cdTarget || context.conditional || dynamic)
          )
            reasons.add("Directory change cannot be determined reliably.");
          commands.push({
            source: node.text,
            operations,
            ...(root === "git" ? { gitEnvironment } : {}),
            tokens: effective.tokens,
            root,
            ...facts,
            pathArgs: [...new Set(paths)],
            arityKey: computeShellArityKey(effective.tokens),
            danger: classifyShellCommandDetail({
              root,
              tokens: effective.tokens,
              writesFiles,
              sudo: effective.sudo,
            }),
            hasDynamic: dynamic,
            cwd: commandCwd,
            cdTarget,
            pipelineId: context.pipelineId,
            downloadTargets: facts.downloadTargets,
          });
          if (DIRECTORY_COMMANDS.has(root)) {
            context.lastDirectoryChange = node.id;
            context.cwd =
              cdTarget && !context.conditional && !dynamic
                ? changeDirectory(context.cwd, cdTarget, powershell)
                : undefined;
          }
          // Substitutions have their own cwd but their static policy facts remain useful.
          for (const child of namedChildren(node))
            if (hasDynamic(child)) walkNestedCommands(child, { ...context });
          return;
        }
        if (
          node.type === "subshell" ||
          node.type === "command_substitution" ||
          node.type === "process_substitution"
        ) {
          reasons.add("Nested shell context is incomplete.");
          const nested = { ...context };
          for (const [i, child] of namedChildren(node).entries())
            walk(
              child,
              nested,
              i === namedChildren(node).length - 1 ? redirects : [],
            );
          return;
        }
        if (!CONTAINERS.has(node.type)) {
          reasons.add(`Unsupported shell structure: ${node.type}.`);
          const nested = { ...context, conditional: true };
          for (const [i, child] of namedChildren(node).entries())
            walk(
              child,
              nested,
              i === namedChildren(node).length - 1 ? redirects : [],
            );
          if (nested.cwd === undefined) context.cwd = undefined;
          return;
        }
        for (const child of namedChildren(node)) {
          const previousCwd = context.cwd;
          const previousChange = context.lastDirectoryChange;
          walk(child, context);
          if (
            context.cwd !== previousCwd ||
            context.lastDirectoryChange !== previousChange
          )
            context.cwd = undefined;
        }
      }
      function walkNestedCommands(node: Node, context: WalkContext): void {
        if (node.type === "command") {
          walk(node, context);
          return;
        }
        for (const child of namedChildren(node))
          walkNestedCommands(child, context);
      }
      walk(tree.rootNode, { cwd: ".", conditional: false });
      // PowerShell wrappers and redirections may disappear from normalized argv.
      if (powershell)
        simpleSyntax =
          commands.length === 1 &&
          /^[ \t]*(?:hostname|whoami)[ \t]*$/u.test(command);
      if (!commands.length && command.trim())
        reasons.add("No reliable command facts were extracted.");
      return {
        shellKind,
        commands,
        workdir,
        simpleSyntax: simpleSyntax && !reasons.size && commands.length > 0,
        completeness: reasons.size ? "incomplete" : "complete",
        incompleteReasons: [...reasons],
      };
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}
