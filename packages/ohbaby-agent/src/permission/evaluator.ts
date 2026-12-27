import { createHash } from "node:crypto";
import { coveringRoots, type BoundaryFacts } from "../sandbox/facts.js";
import { redactGit } from "../sandbox/git.js";
import { deniesDirectoryRead, exactGrantKey, fileGrantKey } from "./matcher.js";
import type { ToolExecutionEnvironment } from "../execution/types.js";
import type { PermissionStateStore, Level } from "./types.js";
import { permissionForCall } from "./state.js";
import { localPaths } from "../utils/path-canonicalize.js";
import { normalizeGitArgs } from "../shell/git-args.js";
import { resolveAnalyzedPath } from "../shell/preflight.js";
import { isDefaultApprovalCommand } from "./default-approval.js";

import {
  classifyPermissionCall,
  type PermissionClassification,
} from "./classifier.js";
import { matchesPermissionRule } from "./matcher.js";
import type {
  PermissionCall,
  PermissionDecision,
  PermissionRule,
  PermissionState,
} from "./types.js";

function allow(): PermissionDecision {
  return { type: "allow" };
}

function ask(
  reason?: string,
  input: { readonly rememberable?: boolean } = {},
): PermissionDecision {
  const decision: Extract<PermissionDecision, { readonly type: "ask" }> = reason
    ? { reason, type: "ask" }
    : { type: "ask" };
  return input.rememberable === undefined
    ? decision
    : { ...decision, rememberable: input.rememberable };
}

function deny(reason: string): PermissionDecision {
  return { reason, type: "deny" };
}

function evaluateSessionDenyRules(
  call: PermissionCall,
  rules: readonly PermissionRule[],
  legacyDenyToolName?: string,
): PermissionDecision | undefined {
  for (const rule of rules) {
    if (rule.decision === "deny" && matchesPermissionRule(call, rule)) {
      return deny(rule.reason ?? "Denied by session permission rule.");
    }
  }
  return legacyDenyToolName
    ? evaluateSessionDenyRules({ ...call, toolName: legacyDenyToolName }, rules)
    : undefined;
}

function evaluateSessionAllowRules(
  call: PermissionCall,
  rules: readonly PermissionRule[],
): PermissionDecision | undefined {
  for (const rule of rules) {
    if (rule.decision === "allow" && matchesPermissionRule(call, rule)) {
      return allow();
    }
  }
  return undefined;
}

function isDefaultApproved(analysis: PermissionCall["shellAnalysis"]): boolean {
  return (
    !!analysis?.simpleSyntax &&
    analysis.commands.every((command, i) =>
      isDefaultApprovalCommand(
        command,
        i < analysis.commands.length - 1,
        analysis.workdir,
      ),
    )
  );
}

function evaluateLevelFallback(
  call: PermissionCall,
  classification: PermissionClassification,
): PermissionDecision {
  switch (classification.kind) {
    case "readonly":
    case "network":
    case "internal-state":
    case "subagent":
      return allow();
    case "sensitive":
      return ask(
        `Sensitive path access requires confirmation: ${call.toolName}`,
        { rememberable: false },
      );
    case "skill":
      if (call.readsRegisteredSkill) return allow();
      return ask(
        `Skill requires confirmation: ${classification.label ?? call.toolName}`,
      );
    case "bash-dangerous":
      return ask("This command may be dangerous, so it needs your approval.");
    case "dangerous":
      return ask(`Dangerous tool requires confirmation: ${call.toolName}`);
    case "bash-readonly":
    case "bash-mutating":
      return isDefaultApproved(call.shellAnalysis)
        ? allow()
        : ask("This command needs your approval.");
    case "write":
      return ask(`Write tool requires confirmation: ${call.toolName}`);
    default: {
      const unhandled: never = classification.kind;
      return deny(`Unhandled permission category: ${String(unhandled)}`);
    }
  }
}

export function evaluatePermission(
  call: PermissionCall,
  state: PermissionState,
  legacyDenyToolName?: string,
): PermissionDecision {
  // Shell hard restrictions run in preflight, independently of session rules.
  if (state.level === "full-access") return allow();
  const sessionRules = state.sessionRules.get(call.sessionId) ?? [];
  const denyDecision = evaluateSessionDenyRules(
    call,
    sessionRules,
    legacyDenyToolName,
  );
  if (denyDecision) return denyDecision;
  const classification = classifyPermissionCall(call);

  if (
    call.toolName.trim().toLowerCase() === "bash" &&
    call.shellAnalysis?.completeness !== "complete"
  ) {
    return ask(
      "This command is too complex to check automatically, so it can only be allowed once.",
      { rememberable: false },
    );
  }

  if (call.explicitApproval)
    return ask("explicit-approval-required", { rememberable: false });
  if (
    classification.kind !== "sensitive" &&
    evaluateSessionAllowRules(call, sessionRules)
  )
    return allow();

  return evaluateLevelFallback(call, classification);
}

export type ReviewHook = (
  input: ReviewInput,
) => Promise<boolean | { allow: false; reason: string }>;
export interface ReviewInput {
  readonly toolName: string;
  readonly summary: string;
  readonly signal: AbortSignal;
  readonly call: Pick<
    import("../core/tool-scheduler/types.js").ToolCall,
    "sessionId" | "runId" | "messageId" | "contextScopeId" | "callId"
  >;
  readonly rootSessionId: string;
  readonly round: number;
  readonly operation: readonly import("ohbaby-llm").ModelMessage[];
}
export interface PolicyAdmission {
  readonly rootSessionId: string;
  readonly level: Level;
  readonly automatic: boolean;
}
export function admit(
  store: PermissionStateStore,
  rootSessionId: string,
  level: Level = store.getLevel(rootSessionId),
): PolicyAdmission {
  return Object.freeze({
    rootSessionId,
    level,
    automatic: level === "auto-review",
  });
}
export interface PolicyInput extends PermissionCall {
  facts?: BoundaryFacts;
  environment?: ToolExecutionEnvironment;
  legacyDenyToolName?: string;
  toolResults?: boolean;
  directory?: boolean;
  expandedSearch?: boolean;
  customPath?: boolean;
  externalTool?: boolean;
}
export interface PolicyResult {
  decision: PermissionDecision;
  grantKey?: string;
  displayCommand?: string;
  summary: string;
  allowSensitive: boolean;
  basis: readonly ("workspace" | "default" | "rule" | "approval" | "level")[];
  current(): boolean;
  useGrant(): void;
  covers(review: import("../sandbox/facts.js").BoundaryReview): boolean;
}
function commandPolicy(
  input: PolicyInput,
  automatic: boolean,
  defaultApproved: boolean,
): PermissionDecision {
  const { shellAnalysis: analysis, facts, environment } = input;
  if (!analysis || !facts || !environment)
    return ask("Unverified command", { rememberable: false });
  if (facts.operations.some((op) => op.operation === "delete"))
    return ask("Confirm deletion", { rememberable: false });
  let gitIndex = 0;
  let needsApproval = false;
  for (const command of analysis.commands) {
    const { root, tokens, executedScript } = command;
    if (command.hasDynamic || command.inlineEval)
      return ask("Dynamic command", { rememberable: false });
    // Shell path analysis also represents removals as write targets.
    if (
      ["rm", "rmdir", "unlink", "del", "erase", "rd", "remove-item"].includes(
        root,
      )
    )
      return ask("Confirm deletion", { rememberable: false });
    if (["npm", "pnpm", "yarn", "bun"].includes(root)) {
      const task = tokens[1] ?? "";
      if (/^(?:i|install|add|ci|reinstall)$/u.test(task))
        return ask("Confirm dependency installation", { rememberable: false });
      const separator = tokens.indexOf("--");
      if (
        separator >= 0 &&
        tokens
          .slice(separator + 1)
          .some((arg) =>
            /(?:^|=)(?:[a-z]:)?[\\/]|(?:^|[=\\/])\.\.(?:[\\/]|$)/iu.test(arg),
          )
      )
        return ask("Confirm forwarded path arguments", { rememberable: false });
      if (
        tokens.some((a) =>
          /^(?:--prefix|--cwd|--dir|-C|-w|--workspaces?|--filter|-r|--recursive)/u.test(
            a,
          ),
        )
      ) {
        needsApproval = true;
        continue;
      }
      if (/^(?:test|build|check|typecheck|lint|run|run-script)$/u.test(task)) {
        const manifest = resolveAnalyzedPath(
          command,
          "package.json",
          analysis.workdir ?? environment.workdir,
          analysis.shellKind,
          environment.fs.paths,
        );
        // Bun can also report the task name as an executed script.
        needsApproval ||= !facts.operations.some(
          (o) =>
            o.operation === "execute" &&
            o.original === "package.json" &&
            o.lexical === manifest &&
            o.type === "file" &&
            o.roots.some((r) => r.kind === "workspace"),
        );
        continue;
      }
    }
    if (defaultApproved) continue;
    if (root === "git") {
      const git = facts.git.at(gitIndex++);
      const [op, ...args] = normalizeGitArgs(tokens.slice(1));
      if (
        !git?.complete ||
        !git.repository ||
        !coveringRoots(environment, git.repository, "execute").some(
          (r) => r.kind === "workspace",
        )
      )
        return ask("Unverified repository or target", { rememberable: false });
      if (op === "push") {
        if (!automatic || !git.configured || !git.refs.length)
          return ask("Confirm Git push", { rememberable: false });
      } else if (
        !["add", "commit", "status", "diff", "log", "show", "branch"].includes(
          op,
        ) ||
        args.some((a) =>
          /^--(?:amend|fixup|squash|delete|force)|^-[dD]$/u.test(a),
        ) ||
        (op === "branch" && args.length)
      )
        return ask("Confirm Git operation", { rememberable: false });
      continue;
    }
    if (
      executedScript &&
      facts.operations.some(
        (o) =>
          o.operation === "execute" &&
          o.original === executedScript &&
          o.type === "file",
      )
    )
      continue;
    if (
      ["cp", "touch", "mkdir", "tee", "echo", "printf", "cat", "cd"].includes(
        root,
      ) &&
      facts.operations.length &&
      !command.source.includes("sudo") &&
      (command.operations?.length ?? 0) > 0
    )
      continue;
    needsApproval = true;
  }
  return needsApproval ? ask("This command needs your approval.") : allow();
}

export function decideTool(
  store: PermissionStateStore,
  admission: PolicyAdmission,
  input: PolicyInput,
): PolicyResult {
  const { rootSessionId, level, automatic } = admission;
  const { facts, environment: env, sessionId, toolName, shellAnalysis } = input;
  input = { ...input, fsId: env?.fs.id };
  const state = permissionForCall(store, sessionId, level);
  const rules = state.sessionRules.get(sessionId) ?? [];
  const targets = facts?.operations ?? [];
  const command =
    typeof input.params.command === "string" && shellAnalysis
      ? input.params.command
      : undefined;
  const display = command && redactGit(command);
  const parts = [
    display && shellAnalysis?.workdir && shellAnalysis.workdir !== facts?.cwd
      ? display + "\ncwd: " + redactGit(shellAnalysis.workdir)
      : display,
    ...targets.map((o) =>
      [
        o.operation === "search" &&
        o.type === "directory" &&
        (toolName === "grep" || toolName === "glob")
          ? "search recursively"
          : o.operation,
        redactGit(o.realpath),
        ...o.missingParents.map((p) => "mkdir " + redactGit(p)),
      ].join(" "),
    ),
    ...(facts?.git ?? []).map((g) =>
      redactGit([g.repository, ...g.urls, ...g.refs].join(" ")),
    ),
  ];
  const basis: PolicyResult["basis"][number][] = targets.map((o) => {
    if (level === "full-access") return "level";
    const sensitive = o.sensitive.some((h) => {
      if (
        input.toolResults &&
        ["session-data", "ohbaby-config", "ohbaby-data"].includes(h.reason)
      )
        return false;
      return !(
        h.reason === "ohbaby-config" &&
        o.operation === "read" &&
        o.roots.some((r) => r.kind === "active-skill")
      );
    });
    if (sensitive) return "approval";
    if (o.operation === "read" || o.operation === "search") return "default";
    if (o.operation !== "delete" && o.roots.length) return "workspace";
    return "approval";
  });
  const sensitive = targets.some(
    (o, i) => o.sensitive.length && basis[i] === "approval",
  );
  let key: string | undefined;
  let matched = false;
  const decide = (): PermissionDecision => {
    if (level === "full-access") return allow();
    // Calls with boundary facts have their own operation-aware defaults below.
    const initial = facts
      ? evaluateSessionDenyRules(input, rules, input.legacyDenyToolName)
      : evaluatePermission(input, state, input.legacyDenyToolName);
    if (initial?.type === "deny") return initial;
    for (const op of targets) {
      for (const name of [
        toolName,
        shellAnalysis
          ? "external_directory_shell"
          : op.operation === "write"
            ? "external_directory_write"
            : "external_directory_read",
        ...(op.sensitive.length ? ["sensitive_path"] : []),
      ]) {
        const denied = evaluateSessionDenyRules(
          {
            ...input,
            toolName: name,
            resolvedPath: op.realpath,
            params: { path: op.original },
          },
          rules,
        );
        if (denied) return denied;
      }
      if (input.directory && env) {
        const hit = rules.find((r) =>
          [op.lexical, op.realpath].some((path) =>
            deniesDirectoryRead(
              r,
              toolName,
              path,
              env.workdir,
              env.fs.id,
              env.fs.paths,
            ),
          ),
        );
        if (hit)
          return deny(
            hit.reason ??
              "A session permission rule denies this directory or one of its entries",
          );
      }
    }
    if (input.expandedSearch)
      return ask(
        "Search target changed from a file to a directory. Confirm recursive search",
        { rememberable: false },
      );
    const defaultApproved = !!facts && isDefaultApproved(shellAnalysis);
    if (
      input.explicitApproval ||
      sensitive ||
      display !== command ||
      (facts?.complete === false && !defaultApproved) ||
      shellAnalysis?.completeness === "incomplete"
    )
      return ask(
        input.explicitApproval
          ? "explicit-approval-required"
          : sensitive
            ? "Sensitive path access requires confirmation"
            : "Confirm this command",
        { rememberable: false },
      );
    if (input.externalTool && !evaluateSessionAllowRules(input, rules))
      return ask("Confirm external tool", { rememberable: false });
    if (initial) return initial;
    const base = shellAnalysis
      ? commandPolicy(input, automatic, defaultApproved)
      : allow();
    if (base.type === "ask" && base.rememberable === false) return base;
    if (input.customPath)
      return ask("Confirm external tool target", { rememberable: false });
    const missing: number[] = [];
    for (const [index, op] of targets.entries()) {
      if (basis[index] !== "approval") continue;
      const name = shellAnalysis
        ? "external_directory_shell"
        : "external_directory_write";
      if (
        evaluateSessionAllowRules(
          {
            ...input,
            toolName: name,
            params: { path: op.original },
            resolvedPath: op.realpath,
          },
          rules,
        )
      )
        basis[index] = "rule";
      else missing.push(index);
    }
    const commandApproval =
      base.type === "ask" && !evaluateSessionAllowRules(input, rules);
    if (!missing.length && !commandApproval) return allow();
    const identity =
      env &&
      exactGrantKey(
        toolName,
        facts,
        env.fs.paths,
        command,
        shellAnalysis?.workdir,
      );
    // Remember only the gap shown to the user. Losing workspace coverage
    // cannot make a report-only grant authorize its producer.
    if (identity)
      key = command
        ? JSON.stringify([identity, missing, commandApproval])
        : identity;
    if (key && env?.workspace && env.fs.id !== "local") {
      const commandScope = command && [
        env.platform,
        env.process.shellPath,
        createHash("sha256")
          .update(JSON.stringify(Object.entries(env.commandEnv ?? {})))
          .digest("hex"),
      ];
      key = JSON.stringify([
        env.workspace,
        env.workspaceGrant,
        env.workdir,
        key,
        commandScope,
      ]);
    }
    if (key && store.hasGrant(rootSessionId, key)) {
      matched = true;
      for (const index of missing) basis[index] = "rule";
      return allow();
    }
    return commandApproval
      ? base
      : ask("Confirm " + (parts[1 + missing[0]] ?? toolName));
  };
  const decision = decide();
  const summary =
    parts
      .filter(
        (part, index) =>
          part &&
          (index === 0 ||
            index > targets.length ||
            basis[index - 1] === "approval" ||
            input.explicitApproval === true ||
            input.expandedSearch),
      )
      .join("\n") || toolName;
  const snapshot = JSON.stringify(rules);
  return {
    decision,
    basis,
    summary: env?.workspace
      ? [
          "Workspace " +
            env.workspace +
            " (" +
            (env.deviceLabel ?? env.fs.id) +
            ") " +
            redactGit(env.workdir),
          ...(command && env.platform
            ? [
                "Shell: " +
                  (env.process.shellPath ?? "unavailable") +
                  " (" +
                  env.platform +
                  ")",
                "cwd: " + redactGit(shellAnalysis?.workdir ?? env.workdir),
                ...Object.entries(env.commandEnv ?? {}).map(
                  ([key, value]) =>
                    "env " +
                    key +
                    (value === undefined
                      ? " (unset)"
                      : value === ""
                        ? " (empty)"
                        : " (set)"),
                ),
              ]
            : []),
          summary,
        ].join("\n")
      : summary,
    grantKey: key,
    useGrant: (): void => {
      matched = !!key && store.hasGrant(rootSessionId, key);
    },
    displayCommand: display !== command ? display : undefined,
    allowSensitive: level === "full-access" || sensitive,
    // Losing an unrelated root never widens the set of approved operations.
    covers: (review) =>
      review.valid ||
      (!!facts &&
        !review.changed.length &&
        !review.gitChanged &&
        review.current.complete === facts.complete &&
        !review.current.operations.some((o) => o.restrictions.length) &&
        review.coverageChanged.every(
          (index) =>
            basis[index] !== "workspace" ||
            review.current.operations[index].roots.length > 0,
        )),
    current: () =>
      level === "full-access" ||
      ((!matched || (!!key && store.hasGrant(rootSessionId, key))) &&
        snapshot === JSON.stringify(store.getSessionRules(sessionId))),
  };
}

// Idle restoration never creates a tool call or a permission request. The
// separate restore confirmation covers sensitive access and listed deletes.
export function restoreAccess(
  store: PermissionStateStore,
  sessionId: string,
  file: string,
  outside: boolean,
): "inside" | "outside" | "denied" {
  const state = store.getState(sessionId);
  const location = outside ? "outside" : "inside";
  if (state.level === "full-access") return location;
  const rules = state.sessionRules.get(sessionId) ?? [];
  const target = {
    sessionId,
    callId: "rewind",
    messageId: "rewind",
    resolvedPath: file,
    params: { path: file, file_path: file },
  };
  const external = {
    ...target,
    toolName: "external_directory_write",
    category: "dangerous" as const,
  };
  for (const toolName of [
    "read",
    "write",
    "edit",
    "external_directory_read",
    "external_directory_write",
    "sensitive_path",
  ]) {
    if (
      evaluateSessionDenyRules(
        { ...target, toolName, category: "readonly" },
        rules,
      )
    )
      return "denied";
  }
  if (
    !outside ||
    evaluateSessionAllowRules(external, rules) ||
    ["write", "edit"].some((tool) =>
      store.hasGrant(
        sessionId,
        fileGrantKey(tool, "local", "write", file, localPaths),
      ),
    )
  )
    return location;
  return "denied";
}
