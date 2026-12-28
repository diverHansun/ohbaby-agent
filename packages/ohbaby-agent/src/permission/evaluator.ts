import { projectTask } from "../shell/interpreters.js";
import { resolveAnalyzedPath } from "../shell/preflight.js";
import {
  authorizationDependencies,
  coveringRoots,
  type BoundaryFacts,
} from "../sandbox/facts.js";
import { redactGit } from "../sandbox/git.js";
import { deniesDirectoryRead, exactGrantKey, fileGrantKey } from "./matcher.js";
import type { ToolExecutionEnvironment } from "../execution/types.js";
import type { PermissionStateStore, Level } from "./types.js";
import { permissionForCall } from "./state.js";
import { localPaths } from "../utils/path-canonicalize.js";
import { normalizeGitArgs } from "../shell/git-args.js";
import {
  matchesSystemQueryTarget,
  systemQueryName,
} from "../shell/path-args.js";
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
      isDefaultApprovalCommand(command, i < analysis.commands.length - 1),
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
  commitGrant?: () => void;
  covers(review: import("../sandbox/facts.js").BoundaryReview): boolean;
}
function ordinaryGit(op: string, args: readonly string[]): boolean {
  const options = (pattern: RegExp): boolean =>
    args.every((a) => !a.startsWith("-") || a === "--" || pattern.test(a));
  switch (op) {
    case "status":
      return options(/^(?:-[sb]+|--(?:short|branch|porcelain(?:=v[12])?))$/u);
    case "diff":
    case "log":
      return (
        options(
          /^(?:-[pbcmu]|-\d+|--(?:stat|name-only|name-status|oneline|source|cached|staged|no-color|no-ext-diff|no-textconv|patch))$/u,
        ) && !args.some((a) => a.includes(":"))
      );
    case "show":
      return args.length === 1 && /^[\w./-]+:[^:]+$/u.test(args[0]);
    case "ls-files":
      return options(
        /^(?:-[mco]+|--(?:cached|modified|others|exclude-standard))$/u,
      );
    case "branch":
      return !args.length;
    case "add":
      return options(/^(?:-A|--all|-u|--update)$/u);
    case "commit":
      return args.length === 2 && ["-m", "--message"].includes(args[0]);
    default:
      return false;
  }
}
function commandPolicy(
  input: PolicyInput,
  automatic: boolean,
): PermissionDecision {
  const { shellAnalysis: analysis, facts, environment } = input;
  if (!analysis || !facts || !environment)
    return ask("Unverified command", { rememberable: false });
  if (facts.operations.some((op) => op.operation === "delete"))
    return ask("Confirm deletion", { rememberable: false });
  let gitIndex = 0;
  let needsApproval = false;
  if (!analysis.simpleSyntax)
    return ask("Uncertain command syntax or program override", {
      rememberable: false,
    });
  for (const [index, command] of analysis.commands.entries()) {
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
    const program = facts.programs?.find((p) => p.index === index);
    const entry = (name: string): boolean => {
      const lexical = resolveAnalyzedPath(
        command,
        name,
        analysis.workdir ?? environment.workdir,
        analysis.shellKind,
        environment.fs.paths,
      );
      return facts.operations.some(
        (o) =>
          o.operation === "execute" &&
          o.lexical === lexical &&
          o.type === "file" &&
          !!o.version,
      );
    };
    if (["npm", "pnpm", "yarn", "bun"].includes(root)) {
      const task = tokens[1] ?? "";
      if (/^(?:i|install|add|ci|reinstall)$/u.test(task))
        return ask("Confirm dependency installation", { rememberable: false });
      if (program && projectTask(tokens) && entry("package.json")) {
        needsApproval = true;
        continue;
      }
      return ask("Confirm project task or package manager execution", {
        rememberable: false,
      });
    }
    const system = systemQueryName(tokens[0]);
    if (
      system &&
      !facts.operations.some(
        (o) =>
          o.original === tokens[0] &&
          o.type === "file" &&
          matchesSystemQueryTarget(system, o.realpath),
      )
    )
      return ask("Unverified system program", { rememberable: false });
    if (
      isDefaultApprovalCommand(
        command,
        index < analysis.commands.length - 1,
        true,
      )
    )
      continue;
    const verifiedReadFile = (path: string): boolean =>
      facts.operations.some(
        (o) =>
          o.operation === "read" &&
          o.original === path &&
          o.lexical ===
            resolveAnalyzedPath(
              command,
              path,
              analysis.workdir ?? environment.workdir,
              analysis.shellKind,
              environment.fs.paths,
            ) &&
          o.type === "file",
      );
    // Archive flags are also common for copying a single ordinary file.
    if (
      root === "cp" &&
      command.operations?.some(
        ({ copy }) => copy?.recursive && !copy.sources.every(verifiedReadFile),
      )
    )
      return ask("Recursive copy may include unverified files", {
        rememberable: false,
      });
    if (root === "git") {
      const git = facts.git.at(gitIndex++);
      const [op, ...args] = normalizeGitArgs(tokens.slice(1));
      if (!git?.complete || !program)
        return ask("Unverified Git program or configuration", {
          rememberable: false,
        });
      if (op === "--version" && !args.length) continue;
      if (
        !git.repository ||
        (["add", "commit", "push"].includes(op) &&
          !coveringRoots(environment, git.repository, "execute").some(
            (r) => r.kind === "workspace",
          ))
      )
        return ask("Unverified repository or target", { rememberable: false });
      const flags = args.includes("--")
        ? args.slice(0, args.indexOf("--"))
        : args;
      const patch =
        (["log", "diff"].includes(op) &&
          flags.some((a) => ["-p", "--patch", "-u", "-c"].includes(a))) ||
        (op === "diff" &&
          !flags.some((a) =>
            ["--stat", "--name-only", "--name-status"].includes(a),
          ));
      if (patch) {
        const paths = args.includes("--")
          ? args.slice(args.indexOf("--") + 1)
          : [];
        if (
          tokens.includes("-C") ||
          !paths.length ||
          !paths.every(verifiedReadFile)
        )
          return ask("Git may show file contents beyond the verified paths", {
            rememberable: false,
          });
      }
      if (op === "push") {
        if (!automatic || !git.configured || !git.refs.length)
          return ask("Confirm Git push", { rememberable: false });
      } else if (!ordinaryGit(op, args))
        return ask("Confirm Git operation", { rememberable: false });
      if (git.hooks?.length) {
        if (!git.hooks.every(entry))
          return ask("Unverified Git hook", { rememberable: false });
        needsApproval = true;
      }
      continue;
    }
    if (executedScript) {
      if (
        ["source", "."].includes(root) ||
        !entry(executedScript) ||
        (command.interpreter && (!program || tokens[1] !== executedScript)) ||
        (!command.interpreter && !tokens[0].includes("/"))
      )
        return ask("Unverified script or interpreter", { rememberable: false });
      needsApproval = true;
      continue;
    }
    if (
      ["cp", "touch", "mkdir", "tee", "echo", "printf"].includes(root) &&
      facts.operations.length &&
      !command.source.includes("sudo") &&
      (command.operations?.length ?? 0) > 0
    )
      continue;
    if (root !== "curl" || !command.downloadTargets?.length)
      return ask("Unverified command or options", { rememberable: false });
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
    ...targets.map((o) =>
      [
        o.operation === "search" &&
        o.type === "directory" &&
        (toolName === "grep" || toolName === "glob")
          ? "search recursively"
          : !shellAnalysis && o.operation === "write"
            ? o.type === "missing"
              ? "create"
              : "replace"
            : o.operation,
        redactGit(o.realpath),
        ...(shellAnalysis && o.operation === "write"
          ? [o.type === "missing" ? "(new)" : "(existing)"]
          : []),
        ...(o.lexical !== o.realpath ? ["via", redactGit(o.lexical)] : []),
        ...(!shellAnalysis &&
        o.original !== o.realpath &&
        o.original !== o.lexical
          ? ["from", redactGit(o.original)]
          : []),
        ...o.sensitive.map((hit) => "(" + hit.reason + ")"),
        ...o.missingParents.map((p) => "mkdir " + redactGit(p)),
      ].join(" "),
    ),
    ...(facts?.programs ?? []).map(
      (p) => (p.search ? "PATH candidate " : "program ") + redactGit(p.path),
    ),
    ...(facts?.incompleteReasons ?? []).map(redactGit),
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
        // A file preview uses read defaults but must still honor explicit
        // denials applying to the original write tool.
        ...(!shellAnalysis &&
        input.category === "write" &&
        op.operation === "read"
          ? ["external_directory_write"]
          : []),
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
    if (
      input.explicitApproval ||
      sensitive ||
      display !== command ||
      facts?.complete === false ||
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
    const base = shellAnalysis ? commandPolicy(input, automatic) : allow();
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
      base.type === "ask" &&
      (targets.some((o) => o.operation === "execute") ||
        !evaluateSessionAllowRules(input, rules));
    if (!missing.length && !commandApproval) return allow();
    // Trust in a bare login query is for this invocation only.
    if (
      shellAnalysis?.commands.some(
        (c, index) =>
          !c.executedScript &&
          !["pwd", "cd", "printf", "echo"].includes(c.root) &&
          !facts?.programs?.some((p) => p.index === index && !p.search),
      )
    )
      return ask("Program identity could not be confirmed for reuse.", {
        rememberable: false,
      });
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
      const commandScope = command && [env.platform, env.process.shellPath];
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
      : ask(
          command
            ? "Confirm this command"
            : "Allow this change outside the selected workspaces?",
          key ? {} : { rememberable: false },
        );
  };
  const decision = decide();
  // Keep the displayed command first so clients can render it separately.
  const summary = [display];
  if (env?.workspace) {
    summary.push(
      "Workspace " +
        env.workspace +
        " (" +
        (env.deviceLabel ?? env.fs.id) +
        ") " +
        redactGit(env.workdir),
    );
  } else if (facts && env?.fs.id === "local") {
    summary.push("Local working directory: " + redactGit(env.workdir));
  }
  if (command && env?.workspace && env.platform) {
    summary.push(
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
    );
  } else if (shellAnalysis?.workdir && shellAnalysis.workdir !== facts?.cwd) {
    summary.push("cwd: " + redactGit(shellAnalysis.workdir));
  }
  const snapshot = JSON.stringify(rules);
  return {
    decision,
    basis,
    summary: [...summary, ...parts].filter(Boolean).join("\n") || toolName,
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
        !review.grantsChanged &&
        !review.programsChanged &&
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
  environment: ToolExecutionEnvironment,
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
        fileGrantKey(tool, "local", "write", file, localPaths, {
          cwd: environment.workdir,
          grants: authorizationDependencies(environment, [file]),
        }),
      ),
    )
  )
    return location;
  return "denied";
}
