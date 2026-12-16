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
): PermissionDecision | undefined {
  for (const rule of rules) {
    if (rule.decision === "deny" && matchesPermissionRule(call, rule)) {
      return deny(rule.reason ?? "Denied by session permission rule.");
    }
  }
  return undefined;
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

function evaluateInvariantDecision(
  call: PermissionCall,
  classification: PermissionClassification,
): PermissionDecision | undefined {
  if (classification.kind === "sensitive") {
    return ask(
      `Sensitive path access requires confirmation: ${call.toolName}`,
      { rememberable: false },
    );
  }
  return undefined;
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
      return call.shellAnalysis?.defaultApproved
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
  const classification = classifyPermissionCall(call);
  const sessionRules = state.sessionRules.get(call.sessionId) ?? [];
  const denyDecision =
    evaluateSessionDenyRules(call, sessionRules) ??
    (legacyDenyToolName
      ? evaluateSessionDenyRules(
          { ...call, toolName: legacyDenyToolName },
          sessionRules,
        )
      : undefined);
  if (denyDecision) {
    return denyDecision;
  }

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
  const invariantDecision = evaluateInvariantDecision(call, classification);
  if (invariantDecision) {
    return invariantDecision;
  }

  const allowDecision = evaluateSessionAllowRules(call, sessionRules);
  if (allowDecision) {
    return allowDecision;
  }

  return evaluateLevelFallback(call, classification);
}
