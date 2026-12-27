import type { ShellExecutionBinding } from "../shell/execution.js";
import type { ToolExecutionEnvironment } from "../execution/types.js";
import { grantsCurrent, type BoundaryReview } from "../sandbox/facts.js";
import type { PolicyResult } from "./evaluator.js";
import path from "node:path";
import {
  localPaths,
  pathKey,
  localPathQueries,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import type { ShellCommandAnalysis } from "../shell/analysis/types.js";
import {
  physicalShellPath,
  resolveAnalyzedPath,
  ShellPreflightError,
  type ShellKind,
  type ShellPreflightInput,
  type ShellPreflightResult,
} from "../shell/preflight.js";
const DOWNLOADS = new Set([
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-restmethod",
  "invoke-webrequest",
]);
const SHELLS = new Set([
  "bash",
  "cmd",
  "iex",
  "invoke-expression",
  "powershell",
  "pwsh",
  "sh",
  "zsh",
  "source",
  ".",
]);
function rootTarget(value: string, rules: TargetPaths): boolean {
  return (
    pathKey(value, rules) === pathKey(rules.home, rules) ||
    ["/", "/*", "~", "~/", "\\"].includes(value) ||
    /^[A-Za-z]:[\\/]*$/u.test(value)
  );
}
function reject(message: string): never {
  throw new ShellPreflightError(message);
}
function isDestructiveRemoval(
  command: ShellCommandAnalysis,
  kind: ShellKind,
): boolean {
  const root = path.win32
    .basename(command.root)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  const args = command.tokens.slice(1);
  const flags = args.filter((arg) => arg.startsWith("-")).join("");
  const lower = args.map((arg) => arg.toLowerCase());
  return (
    (root === "rm" && /r|R/u.test(flags) && flags.includes("f")) ||
    (kind === "powershell" &&
      ["remove-item", "rm", "del", "erase"].includes(root) &&
      lower.includes("-recurse") &&
      lower.includes("-force"))
  );
}
function assertPolicy(
  command: ShellCommandAnalysis,
  kind: ShellKind,
  rules: TargetPaths,
): void {
  const root = path.win32
    .basename(command.root)
    .toLowerCase()
    .replace(/\.exe$/u, "");
  if (
    isDestructiveRemoval(command, kind) &&
    command.tokens.slice(1).some((value) => rootTarget(value, rules))
  )
    reject("Command is blacklisted: destructive removal of a root path.");
  if (["format", "shutdown", "reboot", "halt", "poweroff"].includes(root))
    reject(`Command is blacklisted: ${root}.`);
}
export async function preflightShellCommand(
  input: ShellPreflightInput,
): Promise<ShellPreflightResult> {
  const rules = input.files?.paths ?? localPaths;
  const analysis = input.shellAnalysis;
  // cmd has no grammar. Retain only direct, unambiguous existing policy patterns.
  if (analysis.shellKind === "cmd") {
    if (
      /^\s*(?:rmdir|rd|del|erase)\s+(?=[^&|\n]*\/s\b)(?=[^&|\n]*\/q\b)[^&|\n]*(?:[A-Za-z]:[\\/]?|[\\/])\s*$/iu.test(
        input.command,
      ) ||
      /^\s*(?:format|shutdown|reboot|halt|poweroff)(?:\s|$)/iu.test(
        input.command,
      )
    )
      reject("Command is blacklisted: destructive system command.");
  }
  const pipelines = new Set<number>();
  for (const command of analysis.commands) {
    assertPolicy(command, analysis.shellKind, rules);
    const name = path.win32.basename(command.root);
    if (command.pipelineId !== undefined && DOWNLOADS.has(name))
      pipelines.add(command.pipelineId);
    if (
      command.pipelineId !== undefined &&
      pipelines.has(command.pipelineId) &&
      SHELLS.has(name)
    )
      reject(
        "Command pipes downloaded content into a shell; use a reviewed file and explicit execution instead.",
      );
  }
  const cdTargets = new Set<string>();
  const resolvedPaths = new Set<string>();
  const downloaded = new Set<string>();
  let resolvedHome: string | undefined;
  for (const command of analysis.commands) {
    const resolve = async (target: string): Promise<string | undefined> => {
      const candidate = resolveAnalyzedPath(
        command,
        target,
        input.cwd,
        analysis.shellKind,
        rules,
      );
      if (!candidate) return;
      const files = input.files ?? localPathQueries;
      const cwd = resolveAnalyzedPath(
        command,
        ".",
        input.cwd,
        analysis.shellKind,
        rules,
      );
      const path =
        target === command.cdTarget
          ? candidate
          : await physicalShellPath(files, cwd ?? input.cwd, target, candidate);
      return files.targetPath(path);
    };
    // Only execution facts consume a downloaded file, never its output/path argument.
    if (command.executedScript) {
      const script = await resolve(command.executedScript);
      if (script && downloaded.has(pathKey(script, rules)))
        reject(
          "Command downloads a file and executes it in the same shell request.",
        );
      if (script) resolvedPaths.add(script);
    }
    for (const target of command.pathArgs) {
      const resolved = await resolve(target);
      if (!resolved) continue;
      if (isDestructiveRemoval(command, analysis.shellKind)) {
        resolvedHome ??= await (input.files ?? localPathQueries).targetPath(
          rules.home,
        );
        if (
          rootTarget(resolved, rules) ||
          pathKey(resolved, rules) === pathKey(resolvedHome, rules)
        )
          reject("Command is blacklisted: destructive removal of a root path.");
      }
      if (target === command.cdTarget) cdTargets.add(resolved);
      else resolvedPaths.add(resolved);
    }
    for (const target of command.downloadTargets ?? []) {
      const resolved = await resolve(target);
      if (resolved) downloaded.add(pathKey(resolved, rules));
    }
  }
  return { cdTargets: [...cdTargets], resolvedPaths: [...resolvedPaths] };
}

interface CallIdentity {
  callId: string;
  runId?: string;
  sessionId: string;
  messageId: string;
  contextScopeId?: string;
}
const approved = new WeakMap<
  ShellExecutionBinding,
  {
    identity: string;
    signal: AbortSignal;
    environment: ToolExecutionEnvironment;
  }
>();
function identity(call: CallIdentity): string {
  return JSON.stringify([
    call.sessionId,
    call.runId,
    call.contextScopeId,
    call.messageId,
    call.callId,
  ]);
}
export function authorizeShell(
  binding: ShellExecutionBinding | undefined,
  call: CallIdentity,
  signal: AbortSignal,
  policy: PolicyResult | undefined,
  environment: ToolExecutionEnvironment | undefined,
): ShellExecutionBinding | undefined {
  if (!binding || !policy) return;
  if (!environment || !binding.facts || !binding.review) return;
  const review = binding.review.bind(binding);
  const authorized = Object.freeze({
    ...binding,
    args: Object.freeze([...binding.args]),
    commandPrefix: Object.freeze([...binding.commandPrefix]),
    review: async (): Promise<BoundaryReview> => {
      const checked = await review();
      const valid =
        policy.current() &&
        policy.covers(checked) &&
        grantsCurrent(environment, checked.current);
      if (valid && policy.commitGrant) {
        signal.throwIfAborted();
        environment.assertCurrent?.();
        const save = policy.commitGrant;
        policy.commitGrant = undefined;
        save();
      }
      return { ...checked, valid };
    },
  });
  approved.set(authorized, { identity: identity(call), signal, environment });
  return authorized;
}
export function consumeShell(
  call: CallIdentity & {
    shellExecution?: ShellExecutionBinding;
    environment?: ToolExecutionEnvironment;
    signal: AbortSignal;
  },
): ShellExecutionBinding {
  const binding = call.shellExecution;
  if (!binding)
    throw new ShellPreflightError(
      "Bash requires a tool execution environment and a bound permission decision.",
    );
  const proof = approved.get(binding);
  approved.delete(binding);
  if (
    proof?.signal !== call.signal ||
    proof.environment.fs !== call.environment?.fs ||
    proof.environment.workdir !== call.environment.workdir ||
    proof.environment.scopeKey !== call.environment.scopeKey ||
    proof.environment.resolveCommandContext !==
      call.environment.resolveCommandContext ||
    proof.identity !== identity(call)
  )
    throw new ShellPreflightError("Invalid shell execution authorization");
  return binding;
}
