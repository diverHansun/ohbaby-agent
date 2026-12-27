import { projectTask } from "../shell/interpreters.js";
import type { BusInstance } from "../bus/index.js";
import { PermissionEvent } from "./events.js";
import {
  generatePermissionPattern,
  inferPermissionType,
  matchesPermissionRule,
} from "./matcher.js";
import { admit, evaluatePermission } from "./evaluator.js";
import { createPermissionState, permissionForCall } from "./state.js";
import {
  InvalidPermissionChoiceError,
  PermissionUnavailableError,
  PermissionRejectedError,
  PermissionRejectedWithSuggestionError,
} from "./types.js";
import type {
  PermissionCommit,
  PermissionDecision,
  PermissionTerminal,
  PermissionRespondResult,
  PermissionAskInput,
  PermissionOwner,
  PermissionInfo,
  PermissionManager,
  PermissionEventResponse,
  PermissionResponse,
  PermissionStateStore,
  SchedulerPermissionResponse,
} from "./types.js";

interface PendingRequest {
  readonly info: PermissionInfo;
  readonly input: PermissionAskInput &
    Required<Pick<PermissionAskInput, "admission">>;
  readonly resolve: (response: SchedulerPermissionResponse) => void;
  readonly reject: (error: Error) => void;
  readonly onAbort: () => void;
}

export interface PermissionManagerOptions {
  readonly bus: BusInstance;
  readonly generateId?: () => string;
  readonly now?: () => number;
  readonly state?: PermissionStateStore;
  readonly criticalCommit?: (event: PermissionCommit) => void;
  readonly onCommitted?: (event: PermissionCommit) => void;
  readonly onUnavailable?: (
    rootSessionId: string | undefined,
    error: Error,
  ) => void;
  readonly terminalLimit?: number;
}

function defaultGenerateId(): string {
  return `permission_${String(Date.now())}_${Math.random().toString(36).slice(2, 8)}`;
}

function titleFor(input: PermissionAskInput): string {
  return input.reason ?? `Allow ${input.toolName}?`;
}

function requestedSkillName(
  params: Record<string, unknown>,
): string | undefined {
  const value = params.name;
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function createInfo(
  input: PermissionAskInput,
  id: string,
  now: () => number,
): PermissionInfo {
  const type =
    input.category === "skill"
      ? "skill"
      : inferPermissionType(input.toolName, input.params);
  const name =
    type === "skill"
      ? (requestedSkillName(input.params) ?? input.toolName)
      : type === "bash" && typeof input.params.command === "string"
        ? (input.params.command.split(/\s+/)[0] ?? input.toolName)
        : input.toolName;
  const pattern = generatePermissionPattern({
    name,
    params: input.params,
    type,
    shellAnalysis: input.shellAnalysis,
  });
  const display = type === "bash" ? input.displayCommand : undefined;
  const rememberable = !!input.grantKey && input.rememberable !== false;
  const note =
    rememberable &&
    type === "bash" &&
    input.shellAnalysis?.commands.some((c) => projectTask(c.tokens)) &&
    typeof input.metadata?.summary === "string";
  // An exact pattern may itself contain credentials. Only publish a display
  // pattern for a non-rememberable request, never persist it as a rule.
  return {
    id,
    runId: input.runId,
    rootSessionId: input.source.rootSessionId,
    ancestorSessionIds: Object.freeze([...input.source.ancestorSessionIds]),
    sourceLabel: input.source.sourceLabel,
    contextScopeId: input.contextScopeId,
    sessionId: input.sessionId,
    messageId: input.messageId,
    callId: input.callId,
    type,
    name: display?.split(/\s+/u)[0] ?? name,
    title: titleFor(input),
    metadata: {
      category: input.category,
      ...(input.metadata ?? {}),
      params: input.revalidate
        ? type === "bash"
          ? { command: display ?? input.params.command }
          : {}
        : input.params,
      reason: input.reason,
      rememberable,
      ...(note
        ? {
            summary:
              String(input.metadata.summary) +
              "\nAlways allow covers this project task for this session, even if its script changes.",
          }
        : {}),
      toolName: input.toolName,
    },
    pattern: display ? `bash(${display})` : pattern,
    time: {
      created: now(),
    },
  };
}

function validContext(input: Partial<PermissionAskInput>): boolean {
  return Boolean(
    input.runId?.trim() &&
    input.sessionId?.trim() &&
    input.callId?.trim() &&
    input.messageId?.trim() &&
    input.source?.rootSessionId.trim() &&
    input.signal &&
    Array.isArray(input.source.ancestorSessionIds),
  );
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export function createPermissionManager(
  options: PermissionManagerOptions,
): PermissionManager {
  const { bus } = options;
  const generateId = options.generateId ?? defaultGenerateId;
  const now = options.now ?? Date.now;
  const state = options.state ?? createPermissionState({ bus });

  const pending = new Map<string, PendingRequest>();
  const reviews = new Map<AbortController, PermissionOwner>();
  const terminals = new Map<string, PermissionTerminal>();
  const terminalLimit = Math.max(0, options.terminalLimit ?? 1024);
  const failedRoots = new Map<string, PermissionUnavailableError>();
  const revocationScopes = new Set<(input: PermissionOwner) => boolean>();
  let runtimeFailure: PermissionUnavailableError | undefined;
  let disposed = false;

  function isRevoking(input: PermissionOwner): boolean {
    return [...revocationScopes].some((matches) => matches(input));
  }

  function healthError(root: string): PermissionUnavailableError | undefined {
    return (
      runtimeFailure ??
      failedRoots.get(root) ??
      (disposed ? new PermissionUnavailableError(root) : undefined)
    );
  }

  function terminalFor(
    request: PendingRequest,
    status: PermissionTerminal["status"],
    reason: string,
  ): PermissionTerminal {
    const {
      id,
      sessionId,
      runId,
      callId,
      messageId,
      contextScopeId,
      rootSessionId,
      ancestorSessionIds,
      sourceLabel,
    } = request.info;
    return Object.freeze({
      id,
      sessionId,
      runId,
      callId,
      messageId,
      contextScopeId,
      rootSessionId,
      ancestorSessionIds,
      sourceLabel,
      status,
      reason,
    });
  }

  function remember(terminal: PermissionTerminal): void {
    terminals.set(terminal.id, terminal);
    while (terminals.size > terminalLimit) {
      const oldest = terminals.keys().next();
      if (oldest.done) break;
      terminals.delete(oldest.value);
    }
  }

  function claim(request: PendingRequest): boolean {
    if (pending.get(request.info.id) !== request) return false;
    pending.delete(request.info.id);
    request.input.signal.removeEventListener("abort", request.onAbort);
    return true;
  }

  // Ordinary observers never control a decision that has already committed.
  function notify(action: () => void): void {
    try {
      action();
    } catch {
      /* The transport owns notification recovery. */
    }
  }

  function freeze(
    root: string | undefined,
    cause: Error,
  ): PermissionUnavailableError {
    const failure = new PermissionUnavailableError(root, { cause });
    for (const [controller, owner] of reviews)
      if (!root || owner.source.rootSessionId === root) controller.abort();
    if (root === undefined) runtimeFailure = failure;
    else failedRoots.set(root, failure);
    for (const request of [...pending.values()]) {
      if (root !== undefined && request.info.rootSessionId !== root) continue;
      if (!claim(request)) continue;
      remember(terminalFor(request, "revoked", "unavailable"));
      request.reject(failure);
    }
    notify(() => options.onUnavailable?.(root, failure));
    return failure;
  }

  function existingResult(
    id: string,
    sessionId?: string,
  ): PermissionRespondResult {
    const terminal = terminals.get(id);
    if (
      !terminal ||
      (sessionId !== undefined && terminal.sessionId !== sessionId)
    )
      return "not-pending";
    return terminal.status === "revoked" ? "revoked" : "already-resolved";
  }

  function validateResponse(
    request: PendingRequest,
    response: PermissionResponse | undefined,
  ): void {
    if (
      !response ||
      !["once", "always", "reject", "suggest"].includes(response.type)
    )
      throw new InvalidPermissionChoiceError();
    if (
      response.type === "suggest" &&
      (typeof response.suggestion !== "string" || !response.suggestion.trim())
    )
      throw new InvalidPermissionChoiceError();
    if (
      response.type === "always" &&
      (request.input.rememberable === false ||
        !request.input.grantKey ||
        (response.pattern !== undefined &&
          response.pattern !== request.info.pattern))
    )
      throw new InvalidPermissionChoiceError();
  }

  function settle(
    request: PendingRequest,
    response: PermissionEventResponse,
    reason: string,
    revoked = false,
  ): PermissionRespondResult {
    if (!revoked && isRevoking(request.input)) return "revoked";
    if (
      response.type === "always" ||
      response.type === "once" ||
      response.type === "auto_approved"
    ) {
      try {
        request.input.assertTarget?.();
      } catch {
        revoke(request.info.id, "target_changed");
        return "revoked";
      }
    }
    if (!claim(request)) return existingResult(request.info.id);
    const key = response.type === "always" ? request.input.grantKey : undefined;
    // Bash can still be rescheduled after the UI resolves the question.
    // Bind this intent to that admission only, until its final pre-spawn check.
    const { assertTarget, revalidate, deferGrant } = request.input;
    const checkGrant = key && !deferGrant && assertTarget && revalidate;
    let terminal = terminalFor(
      request,
      revoked ? "revoked" : "resolved",
      reason,
    );
    try {
      options.criticalCommit?.({
        type: "resolved",
        identity: terminal,
        response,
      });
      if (key && deferGrant) {
        const { rootSessionId, pattern } = request.info;
        deferGrant(() => {
          request.input.signal.throwIfAborted();
          assertTarget?.();
          const failure = healthError(rootSessionId);
          if (failure) throw failure;
          state.rememberGrant(rootSessionId, key);
          autoApproveMatching(rootSessionId, key, pattern);
        });
      } else if (key && !checkGrant)
        state.rememberGrant(request.info.rootSessionId, key);
      remember(terminal);
    } catch (cause) {
      terminal = terminalFor(request, "revoked", "unavailable");
      remember(terminal);
      const failure = freeze(
        request.info.rootSessionId,
        cause instanceof Error ? cause : new Error(String(cause)),
      );
      request.reject(failure);
      throw failure;
    }
    // Approval is a synchronous UI decision. A grant for future calls additionally
    // requires fresh path/link facts, which can involve a trip to the target.
    if (key && checkGrant) {
      void checkGrant()
        .then((valid) => {
          request.input.signal.throwIfAborted();
          assertTarget();
          if (!valid || healthError(request.info.rootSessionId)) {
            request.resolve("cancel");
            return;
          }
          state.rememberGrant(request.info.rootSessionId, key);
          request.resolve("always");
          autoApproveMatching(
            request.info.rootSessionId,
            key,
            request.info.pattern,
          );
        })
        .catch(() => {
          request.resolve("cancel");
        });
    } else if (response.type === "reject")
      request.reject(new PermissionRejectedError(request.info.id));
    else if (response.type === "suggest")
      request.reject(
        new PermissionRejectedWithSuggestionError(
          request.info.id,
          response.suggestion,
        ),
      );
    else
      request.resolve(
        response.type === "auto_approved" ? "always" : response.type,
      );

    notify(() =>
      options.onCommitted?.({ type: "resolved", identity: terminal, response }),
    );
    notify(() => {
      bus.publish(PermissionEvent.Replied, {
        permissionId: request.info.id,
        sessionId: request.info.sessionId,
        callId: request.info.callId,
        runId: request.info.runId,
        rootSessionId: request.info.rootSessionId,
        reason,
        response,
      });
    });
    if (key && !checkGrant && !deferGrant)
      autoApproveMatching(
        request.info.rootSessionId,
        key,
        request.info.pattern,
      );
    return "accepted";
  }

  function revoke(id: string, reason: string): PermissionRespondResult {
    const request = pending.get(id);
    return request
      ? settle(request, { type: "cancel" }, reason, true)
      : existingResult(id);
  }

  function revokeMatching(
    matches: (input: PermissionOwner) => boolean,
    reason: string,
  ): void {
    // Observers may synchronously answer or ask again while a batch settles.
    // Protect the entire scope before the first commit or notification.
    revocationScopes.add(matches);
    try {
      for (const [controller, owner] of reviews)
        if (matches(owner)) controller.abort();
      for (const request of [...pending.values()]) {
        if (!matches(request.input)) continue;
        // A failed commit already freezes and settles its whole root. Continue
        // cleanup for other roots without requiring the broken projection.
        try {
          revoke(request.info.id, reason);
        } catch {
          /* Waits are already ended. */
        }
      }
    } finally {
      revocationScopes.delete(matches);
    }
  }

  function pendingDecision(request: PendingRequest): PermissionDecision {
    try {
      // Validate that the root settings still exist. The pending call keeps its admitted level.
      state.getLevel(request.info.rootSessionId);
      return evaluatePermission(
        request.input,
        permissionForCall(
          state,
          request.info.sessionId,
          request.input.admission.level,
        ),
      );
    } catch (error) {
      // A deleted session or failed read cannot authorize a waiting tool.
      revoke(request.info.id, "settings_unavailable");
      throw error;
    }
  }

  function autoApproveMatching(
    sessionId: string,
    key: string,
    pattern: string,
  ): void {
    for (const request of [...pending.values()]) {
      if (
        request.info.rootSessionId !== sessionId ||
        request.input.rememberable === false ||
        healthError(request.info.rootSessionId)
      )
        continue;
      if (request.input.signal.aborted) {
        revokeMatching((candidate) => candidate === request.input, "aborted");
        continue;
      }
      if (request.input.grantKey !== key) continue;
      try {
        if (pendingDecision(request).type === "deny") continue;
        const finish = (): void => {
          if (
            pending.get(request.info.id) === request &&
            !request.input.signal.aborted &&
            state.hasGrant(sessionId, key) &&
            pendingDecision(request).type !== "deny"
          )
            settle(
              request,
              { type: "auto_approved", pattern },
              "auto_approved",
            );
        };
        if (request.input.revalidate)
          void request.input
            .revalidate()
            .then((valid) => {
              if (valid) finish();
            })
            .catch(() => undefined);
        else finish();
      } catch {
        /* A failed read revokes this request; a failed commit freezes its root. */
      }
    }
  }

  return {
    state,
    trackReview(input, controller) {
      if (isRevoking(input) || healthError(input.source.rootSessionId))
        controller.abort();
      else reviews.set(controller, input);
      return () => {
        reviews.delete(controller);
      };
    },
    listPending: () => [...pending.values()].map((request) => request.info),
    getPending: (id) => pending.get(id)?.info,
    getTerminal: (id) => terminals.get(id),
    isHealthy: (root) => !healthError(root),
    freezeRoot: (root, error): void => {
      freeze(root, error);
    },
    freezeRuntime: (error): void => {
      freeze(undefined, error);
    },
    ask(input): Promise<SchedulerPermissionResponse> {
      if (!validContext(input)) {
        return Promise.reject(
          new Error(
            "PERMISSION_INVALID_CONTEXT: A real run, call, session, source and signal are required.",
          ),
        );
      }
      const failure = healthError(input.source.rootSessionId);
      if (failure) return Promise.reject(failure);
      if (isRevoking(input)) return Promise.resolve("cancel");
      if (isAborted(input.signal)) return Promise.resolve("cancel");
      let snapshot;
      try {
        snapshot = permissionForCall(
          state,
          input.sessionId,
          input.admission?.level ?? state.getLevel(input.source.rootSessionId),
        );
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      const decision = evaluatePermission(input, snapshot);
      const key =
        input.grantKey ??
        (input.category === "skill" && typeof input.params.name === "string"
          ? JSON.stringify([input.toolName, input.params.name])
          : undefined);
      input = { ...input, grantKey: key };
      if (
        !key ||
        input.displayCommand !== undefined ||
        (decision.type === "ask" && decision.rememberable === false)
      )
        input = { ...input, rememberable: false };
      if (decision.type === "deny")
        return Promise.reject(new PermissionRejectedError(input.callId));
      const allowRule =
        !input.revalidate &&
        input.rememberable !== false &&
        (snapshot.sessionRules.get(input.sessionId) ?? []).some(
          (rule) =>
            rule.decision === "allow" && matchesPermissionRule(input, rule),
        );
      if (snapshot.level === "full-access") return Promise.resolve("once");
      if (
        key &&
        input.rememberable !== false &&
        state.hasGrant(input.source.rootSessionId, key)
      )
        return Promise.resolve("always");
      if (allowRule && decision.type === "allow")
        return Promise.resolve("always");
      const info = Object.freeze(createInfo(input, generateId(), now));
      if (pending.has(info.id) || terminals.has(info.id))
        return Promise.reject(
          freeze(
            info.rootSessionId,
            new Error("Conflicting permission identity."),
          ),
        );
      const frozenInput = Object.freeze({
        ...input,
        admission:
          input.admission ??
          admit(state, input.source.rootSessionId, snapshot.level),
        source: Object.freeze({
          rootSessionId: info.rootSessionId,
          ancestorSessionIds: info.ancestorSessionIds,
          sourceLabel: info.sourceLabel,
        }),
      });
      return new Promise((resolve, reject) => {
        const request: PendingRequest = {
          info,
          input: frozenInput,
          resolve,
          reject,
          onAbort: () => {
            revokeMatching(
              (candidate) => candidate === request.input,
              "aborted",
            );
          },
        };
        if (isAborted(input.signal)) {
          resolve("cancel");
          return;
        }
        pending.set(info.id, request);
        input.signal.addEventListener("abort", request.onAbort, { once: true });
        try {
          options.criticalCommit?.({ type: "requested", info });
        } catch (cause) {
          freeze(
            info.rootSessionId,
            cause instanceof Error ? cause : new Error(String(cause)),
          );
          return;
        }
        notify(() => options.onCommitted?.({ type: "requested", info }));
        if (isAborted(input.signal)) {
          request.onAbort();
          return;
        }
        if (pending.get(info.id) === request)
          notify(() => {
            bus.publish(PermissionEvent.Updated, { info });
          });
      });
    },
    respond(sessionId, id, response): PermissionRespondResult {
      const request = pending.get(id);
      if (request?.info.sessionId !== sessionId) {
        const terminal = terminals.get(id);
        if (terminal?.sessionId === sessionId) {
          const failure = healthError(terminal.rootSessionId);
          if (failure) throw failure;
        }
        return existingResult(id, sessionId);
      }
      const failure = healthError(request.info.rootSessionId);
      if (failure) throw failure;
      if (isRevoking(request.input)) return "revoked";
      validateResponse(request, response);
      if (request.input.signal.aborted) {
        revoke(id, "aborted");
        return "revoked";
      }
      if (
        (response.type === "once" || response.type === "always") &&
        pendingDecision(request).type === "deny"
      ) {
        return settle(request, { type: "reject" }, "policy_denied");
      }
      return settle(
        request,
        response.type === "always"
          ? { type: "always", pattern: request.info.pattern }
          : response,
        response.type,
      );
    },
    revoke,
    revokeByRun: (runId, reason): void => {
      revokeMatching((input) => input.runId === runId, reason);
    },
    revokeBySession: (sessionId, reason): void => {
      revokeMatching(
        (input) =>
          input.sessionId === sessionId ||
          input.source.rootSessionId === sessionId ||
          input.source.ancestorSessionIds.includes(sessionId),
        reason,
      );
    },
    clearSession(sessionId): void {
      state.clearSession(sessionId);
      revokeMatching(
        (input) =>
          input.sessionId === sessionId ||
          input.source.rootSessionId === sessionId ||
          input.source.ancestorSessionIds.includes(sessionId),
        "session_deleted",
      );
    },
    dispose(): void {
      disposed = true;
      revokeMatching(() => true, "disposed");
    },
  };
}

/** Only manual approvals enter the human port. */
export async function requestApproval(input: {
  permission?: import("../core/tool-scheduler/types.js").PermissionPort;
  admission: import("./evaluator.js").PolicyAdmission;
  policy: import("./evaluator.js").PolicyResult;
  signal: AbortSignal;
  call: import("../core/tool-scheduler/types.js").ToolCall;
  params: Record<string, unknown>;
  shellAnalysis?: PermissionAskInput["shellAnalysis"];
  explicitApproval: boolean;
  fsId?: string;
  assertTarget?: () => void;
  revalidate: () => Promise<boolean>;
}): Promise<SchedulerPermissionResponse> {
  const {
    call,
    policy,
    signal,
    admission,
    permission,
    params,
    shellAnalysis,
    explicitApproval,
    revalidate,
  } = input;
  if (policy.decision.type !== "ask") throw new Error("No pending approval");
  if (admission.automatic)
    throw new Error("Manual approval unavailable during auto-review");
  if (!permission) return "reject";
  if (!call.runId)
    throw new Error("Interactive tool approval requires an actual runId");
  const answer = await permission.ask({
    admission,
    fsId: input.fsId,
    grantKey: policy.grantKey,
    explicitApproval,
    runId: call.runId,
    contextScopeId: call.contextScopeId,
    signal,
    sessionId: call.sessionId,
    messageId: call.messageId,
    callId: call.callId,
    toolName: call.toolName,
    category: call.category,
    params,
    reason: policy.decision.reason,
    rememberable: policy.decision.rememberable,
    displayCommand: policy.displayCommand,
    metadata: { summary: policy.summary },
    assertTarget: input.assertTarget,
    deferGrant: shellAnalysis
      ? (save): void => {
          policy.commitGrant = save;
        }
      : undefined,
    shellAnalysis,
    revalidate,
  });
  if (answer === "always") policy.useGrant();
  return answer;
}
