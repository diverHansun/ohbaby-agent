import { randomUUID } from "node:crypto";
import { isUiInitialPermission } from "ohbaby-sdk";
import type {
  SubmitPromptOptions,
  UiBackendClient,
  UiEvent,
  UiSnapshot,
  UiSessionIndexEntry,
  UiPermissionBinding,
  UiPromptSubmission,
  UiSubagentConversationSelection,
} from "ohbaby-sdk";
import type { DaemonStartupIntent } from "../protocols/jsonrpc/protocol.js";
import type { DaemonPromptItem } from "./prompt-backend.js";
import { SessionOccupiedError, SessionOwnership } from "./session-ownership.js";

export const AUTO_REVIEW_UPGRADE =
  "Update the client to use this Auto-review session";

type InteractionRequestedEvent = Extract<
  UiEvent,
  { type: "interaction.requested" }
>;
type SessionQuestion = InteractionRequestedEvent & {
  readonly sessionId: string;
};

interface ClientView {
  readonly autoReview: boolean;
  bindingGeneration: number;
  subagentWatchAdmission: number;
  subagentWatchSequence: number;
  explicitSubagentWatchSequence: boolean;
  readonly cancelledSubagentWatchIds: Set<string>;
  activeSessionId?: string | null;
  draftPermission?: DaemonStartupIntent["initialPermission"];
  pendingSessionId?: string;
  pendingSubagentWatch?: {
    readonly watchId: string;
    readonly subagentId: string;
  };
  watchedSubagent?: UiSubagentConversationSelection;
}

type InteractionResponseState =
  | {
      readonly kind: "owned";
      readonly bindingGeneration?: number;
      readonly ownerClientId: string;
    }
  | {
      readonly claimToken: string;
      readonly kind: "claimed";
      readonly bindingGeneration?: number;
      readonly ownerClientId: string;
    }
  | {
      readonly kind: "consumed";
      readonly ownerClientId: string;
    };

export interface InteractionResponseClaim {
  readonly claimToken: string;
  readonly permissionSessionId?: string;
}

export class DaemonForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonForbiddenError";
  }
}

export function isDaemonForbiddenError(
  error: unknown,
): error is DaemonForbiddenError {
  return error instanceof DaemonForbiddenError;
}

interface ProvisionalPromptBinding {
  readonly view: ClientView;
  readonly previousSessionId: string | null | undefined;
  readonly previousPendingSessionId: string | undefined;
  readonly sessionId: string;
  readonly generation: number;
  readonly initialWorkspaces?: SubmitPromptOptions["initialWorkspaces"];
  readonly initialPermission?: SubmitPromptOptions["initialPermission"];
  remaining: number;
}

export interface PreparedPromptSubmit {
  readonly finishAdmission: (accepted: boolean) => void;
  readonly options?: SubmitPromptOptions;
  readonly sessionId?: string;
}

type ExecuteCommandInvocation = Parameters<
  UiBackendClient["executeCommand"]
>[0];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseDaemonStartupIntent(value: unknown): DaemonStartupIntent {
  if (!isRecord(value)) {
    return {};
  }
  let startupSessionMode: DaemonStartupIntent["startupSessionMode"];
  if (isRecord(value.startupSessionMode)) {
    const type = value.startupSessionMode.type;
    if (type === "continue" || type === "fresh") {
      startupSessionMode = { type };
    }
  }
  const resumeSessionId =
    typeof value.resumeSessionId === "string"
      ? value.resumeSessionId
      : undefined;
  const initialPermission = isUiInitialPermission(value.initialPermission)
    ? value.initialPermission
    : undefined;

  return {
    ...(value.autoReview === true && { autoReview: true }),
    ...(startupSessionMode === undefined ? {} : { startupSessionMode }),
    ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
    ...(initialPermission === undefined ? {} : { initialPermission }),
  };
}

function resolveStartupActiveSessionId(
  snapshot: { readonly sessions: readonly UiSessionIndexEntry[] },
  intent: DaemonStartupIntent,
): string | null {
  if (intent.resumeSessionId !== undefined) {
    if (
      !snapshot.sessions.some(
        (session) =>
          session.id === intent.resumeSessionId &&
          !session.parentId &&
          !session.isSubagent,
      )
    ) {
      throw new Error(`Session not found: ${intent.resumeSessionId}`);
    }
    return intent.resumeSessionId;
  }
  if (intent.startupSessionMode?.type === "continue") {
    if (snapshot.sessions.length === 0) {
      return null;
    }
    const latest = snapshot.sessions
      .filter(
        (session) =>
          !session.parentId && !session.isSubagent && !session.isSideChat,
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .at(0);
    return latest?.id ?? null;
  }
  return null;
}

function statusForClientSnapshot(
  snapshot: UiSnapshot,
  activeSessionId: string | null,
): UiSnapshot["status"] {
  if (activeSessionId === null) {
    return { kind: "idle" };
  }
  const pending = snapshot.permissions.find(
    (permission) => permission.rootSessionId === activeSessionId,
  );
  if (pending) return { kind: "waiting-for-permission", requestId: pending.id };
  const selectedRuns = snapshot.runs.filter(
    (run) => run.sessionId === activeSessionId,
  );
  if (snapshot.status.kind === "waiting-for-permission") {
    const requestId = snapshot.status.requestId;
    const selectedPermission = snapshot.permissions.find(
      (permission) =>
        permission.id === requestId &&
        selectedRuns.some((run) => run.id === permission.runId),
    );
    if (selectedPermission) {
      return snapshot.status;
    }
  }
  const orderedRuns = [...selectedRuns].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  const activeRun = orderedRuns.find(
    (run) =>
      run.status.kind === "running" ||
      run.status.kind === "waiting-for-permission",
  );
  if (activeRun) {
    return activeRun.status;
  }
  const latestRun = orderedRuns.at(0);
  if (latestRun) {
    return latestRun.status;
  }
  const hasRunScopedError = snapshot.runs.some(
    (run) => run.status.kind === "error",
  );
  return snapshot.status.kind === "error" && !hasRunScopedError
    ? snapshot.status
    : { kind: "idle" };
}

function projectedPermission(
  snapshot: UiSnapshot,
  activeSessionId: string | null,
  view?: ClientView,
): UiSnapshot["permission"] {
  if (!view) return snapshot.permission;
  if (activeSessionId === null)
    return {
      mode: "auto",
      level: "default",
      ...view.draftPermission,
      sessionRules: [],
    };
  const session = snapshot.sessions.find((item) => item.id === activeSessionId);
  if (!session?.executionMode || !session.permissionLevel) return undefined;
  return {
    mode: session.executionMode,
    level: session.permissionLevel,
    sessionRules:
      snapshot.permission?.sessionRules.filter(
        (entry) => entry.sessionId === activeSessionId,
      ) ?? [],
  };
}

function projectSnapshotForClient(
  snapshot: UiSnapshot,
  view: ClientView | undefined,
): UiSnapshot {
  const sideChatIds = view
    ? undefined
    : new Set(snapshot.sessions.filter((s) => s.isSideChat).map((s) => s.id));
  if (sideChatIds?.size === 0) return snapshot;
  // Legacy RPC readers retain the selection and full transcripts of ordinary sessions.
  const activeSessionId = view
    ? (view.activeSessionId ?? null)
    : snapshot.activeSessionId;
  const visible = (id: string): boolean =>
    sideChatIds ? !sideChatIds.has(id) : id === activeSessionId;
  const viewingSideChat =
    view &&
    snapshot.sessions.some(
      (session) => session.isSideChat && session.id === activeSessionId,
    );
  const sessions = sideChatIds
    ? snapshot.sessions.filter((s) => visible(s.id))
    : snapshot.sessions.map((session) => {
        if (visible(session.id)) return session;
        if (
          session.unconsumedSteers &&
          (session.isSideChat || viewingSideChat)
        ) {
          const { unconsumedSteers: _steers, ...metadata } = session;
          return { ...metadata, messages: [] };
        }
        return { ...session, messages: [] };
      });
  return {
    ...snapshot,
    activeSessionId,
    sessions,
    ...(snapshot.contextWindowUsages && {
      contextWindowUsages: snapshot.contextWindowUsages.filter((usage) =>
        visible(usage.sessionId),
      ),
    }),
    permissions: snapshot.permissions.filter((request) =>
      visible(request.rootSessionId),
    ),
    ...(snapshot.prompts && {
      prompts: snapshot.prompts.filter((prompt) => visible(prompt.sessionId)),
    }),
    runs: snapshot.runs.filter((run) => visible(run.sessionId)),
    status: view
      ? statusForClientSnapshot(snapshot, activeSessionId)
      : snapshot.status,
    ...(snapshot.todos && {
      todos: snapshot.todos.filter((entry) => visible(entry.sessionId)),
    }),
    ...(snapshot.goals && {
      goals: snapshot.goals.filter((entry) => visible(entry.sessionId)),
    }),
    permission: projectedPermission(snapshot, activeSessionId, view),
  };
}

function optionsForClientSubmit(
  options: SubmitPromptOptions | undefined,
  view: ClientView | undefined,
): SubmitPromptOptions | undefined {
  if (options?.sessionId !== undefined) {
    return options;
  }
  if (view?.activeSessionId) {
    return { ...options, sessionId: view.activeSessionId };
  }
  return options;
}

function commandInvocationForClient(
  invocation: ExecuteCommandInvocation,
  view: ClientView | undefined,
): ExecuteCommandInvocation {
  if (view?.activeSessionId && invocation.sessionId === undefined) {
    return { ...invocation, sessionId: view.activeSessionId };
  }
  if (invocation.commandId !== "new" || view?.activeSessionId !== null) {
    return invocation;
  }
  const internalArg = "--no-reuse-empty-session";
  if (invocation.argv.includes(internalArg)) {
    return invocation;
  }
  const argv = [...invocation.argv, internalArg];
  return {
    ...invocation,
    argv,
    raw: `${invocation.raw}${invocation.raw.length > 0 ? " " : ""}${internalArg}`,
    rawArgs: argv.join(" "),
  };
}

function selectedSessionIdFromCommandAction(
  action: Extract<UiEvent, { type: "command.result.delivered" }>["action"],
): string | undefined {
  if (action?.kind !== "session.selected" || !isRecord(action.data)) {
    return undefined;
  }
  const choiceId = action.data.choiceId;
  return typeof choiceId === "string" && choiceId.length > 0
    ? choiceId
    : undefined;
}

export function sessionIdForEvent(event: UiEvent): string | null | undefined {
  switch (event.type) {
    case "notice.emitted":
      return event.notice.sessionId;
    case "session.changed":
      return event.version.sessionId;
    case "session.unavailable":
    case "runtime.updated":
      return event.sessionId;
    case "session.updated":
      return event.session.id;
    case "message.appended":
    case "message.updated":
    case "message.part.delta":
    case "message.reasoning.delta":
    case "message.reasoning.end":
    case "todo.updated":
    case "goal.updated":
    case "run.interrupted":
      return event.sessionId;
    case "run.updated":
      return event.run.sessionId;
    case "prompt.submitted":
    case "prompt.updated":
      return event.prompt.sessionId;
    case "context.window.updated":
      return event.usage.sessionId;
    default:
      return undefined;
  }
}

export class DaemonClientViewCoordinator {
  readonly ownership: SessionOwnership;

  constructor(
    private readonly onBindingChanged?: (clientId: string) => void,
    onHolderChanged?: (sessionId: string) => void,
  ) {
    this.ownership = new SessionOwnership(onHolderChanged);
  }

  private advanceBinding(clientId: string, view: ClientView): void {
    view.bindingGeneration += 1;
    this.onBindingChanged?.(clientId);
  }

  private onSubagentUnwatch?: (
    selection: UiSubagentConversationSelection,
  ) => void;
  private readonly clientViews = new Map<string, ClientView>();
  private readonly commandOwnersByInvocationId = new Map<string, string>();
  private readonly commandBindingGenerations = new Map<string, number>();
  private readonly registrationAttempts = new Map<string, number>();
  private readonly commandOwnersByRunId = new Map<string, string>();
  private readonly commandRunsByInvocationId = new Map<string, string>();
  private readonly permissionInvocations = new Set<string>();
  private readonly interactionResponseStates = new Map<
    string,
    InteractionResponseState
  >();
  /** Questions asked by a session, not by one client's command, follow the session. */
  private readonly sessionInteractions = new Map<string, SessionQuestion>();
  private readonly runOwnersByRunId = new Map<string, string>();
  private readonly runSessionIdsByRunId = new Map<string, string>();
  private readonly activePrompts = new Set<DaemonPromptItem>();
  private readonly provisionalPromptBindings = new Map<
    string,
    ProvisionalPromptBinding
  >();

  private readonly disconnectedClientIds = new Set<string>();
  private readonly sessionOperations = new Set<{
    clientId: string;
    sessionId?: string;
  }>();
  private readonly sessionCreations = new Map<string, Promise<unknown>>();
  private readonly sessionAdmissionChecks = new Set<Set<string>>();

  setSubagentUnwatchHandler(
    handler: (selection: UiSubagentConversationSelection) => void,
  ): void {
    this.onSubagentUnwatch = handler;
  }

  private clearSubagentWatch(view: ClientView): void {
    const previous = view.watchedSubagent;
    view.watchedSubagent = undefined;
    if (previous) this.onSubagentUnwatch?.(previous);
  }

  beginSubagentWatchAdmission(
    clientId: string,
    subagentId: string,
    watchId: string,
    watchSequence?: number,
  ): {
    assertCurrent: () => void;
    invalidate: () => void;
    complete: () => void;
  } {
    const view = this.clientViews.get(clientId);
    if (!view || this.disconnectedClientIds.has(clientId))
      throw new DaemonForbiddenError("Client is not connected");
    if (view.cancelledSubagentWatchIds.has(watchId))
      throw Object.assign(
        new DaemonForbiddenError("Subagent watch was cancelled"),
        { code: "SESSION_SCOPE_CHANGED" },
      );
    if (
      (watchSequence === undefined && view.explicitSubagentWatchSequence) ||
      (watchSequence !== undefined &&
        watchSequence <= view.subagentWatchSequence)
    )
      throw Object.assign(
        new DaemonForbiddenError("Subagent watch was superseded"),
        { code: "SESSION_SCOPE_CHANGED" },
      );
    view.subagentWatchSequence =
      watchSequence ?? view.subagentWatchSequence + 1;
    if (watchSequence !== undefined) view.explicitSubagentWatchSequence = true;
    const admission = ++view.subagentWatchAdmission;
    view.pendingSubagentWatch = { subagentId, watchId };
    const current = (): boolean =>
      this.clientViews.get(clientId) === view &&
      !this.disconnectedClientIds.has(clientId) &&
      view.subagentWatchAdmission === admission;
    return {
      assertCurrent: (): void => {
        if (!current())
          throw Object.assign(
            new DaemonForbiddenError("Subagent watch was superseded"),
            { code: "SESSION_SCOPE_CHANGED" },
          );
      },
      invalidate: (): void => {
        if (current()) {
          view.subagentWatchAdmission += 1;
          view.pendingSubagentWatch = undefined;
        }
      },
      complete: (): void => {
        if (current()) view.pendingSubagentWatch = undefined;
      },
    };
  }

  // Retain settled admissions only while an empty-candidate read is in flight.
  // The returned candidate is unknown until that read completes.
  beginSessionAdmissionCheck(): {
    changedSessionIds: ReadonlySet<string>;
    release: () => void;
  } {
    const changedSessionIds = new Set<string>();
    this.sessionAdmissionChecks.add(changedSessionIds);
    return {
      changedSessionIds,
      release: (): void => {
        this.sessionAdmissionChecks.delete(changedSessionIds);
      },
    };
  }

  beginSessionOperation(clientId: string, sessionId?: string): () => void {
    const operation = { clientId, sessionId };
    this.sessionOperations.add(operation);
    if (sessionId)
      for (const check of this.sessionAdmissionChecks) check.add(sessionId);
    return (): void => {
      if (this.sessionOperations.delete(operation) && sessionId)
        for (const check of this.sessionAdmissionChecks) check.add(sessionId);
    };
  }

  hasPendingSessionOperation(clientId: string): boolean {
    return [...this.sessionOperations].some(
      (item) => item.clientId === clientId,
    );
  }

  protectedSessionIds(): readonly string[] {
    return [
      ...new Set(
        [...this.sessionOperations].flatMap((item) =>
          item.sessionId ? [item.sessionId] : [],
        ),
      ),
    ];
  }

  shareSessionCreation<T>(key: string, create: () => Promise<T>): Promise<T> {
    const existing = this.sessionCreations.get(key);
    if (existing) return existing as Promise<T>;
    const result = create().finally(() => {
      if (this.sessionCreations.get(key) === result)
        this.sessionCreations.delete(key);
    });
    this.sessionCreations.set(key, result);
    return result;
  }

  initializeClient(
    clientId: string,
    snapshot: { readonly sessions: readonly UiSessionIndexEntry[] },
    intent: DaemonStartupIntent,
  ): void {
    const activeSessionId = resolveStartupActiveSessionId(snapshot, intent);
    if (
      !intent.autoReview &&
      (intent.initialPermission?.level === "auto-review" ||
        snapshot.sessions.some(
          (s) =>
            s.id === activeSessionId && s.permissionLevel === "auto-review",
        ))
    )
      throw new DaemonForbiddenError(AUTO_REVIEW_UPGRADE);
    const previous = this.clientViews.get(clientId);
    if (previous) this.clearSubagentWatch(previous);
    this.disconnectedClientIds.delete(clientId);
    this.provisionalPromptBindings.delete(clientId);
    this.clientViews.set(clientId, {
      autoReview: intent.autoReview === true,
      bindingGeneration: (previous?.bindingGeneration ?? 0) + 1,
      subagentWatchAdmission: 0,
      subagentWatchSequence: 0,
      explicitSubagentWatchSequence: false,
      cancelledSubagentWatchIds: new Set(),
      activeSessionId,
      ...(activeSessionId !== null || intent.initialPermission === undefined
        ? {}
        : { draftPermission: intent.initialPermission }),
    });
    if (previous) this.onBindingChanged?.(clientId);
  }

  beginRegistration(clientId: string): number {
    const attempt = (this.registrationAttempts.get(clientId) ?? 0) + 1;
    this.registrationAttempts.set(clientId, attempt);
    return attempt;
  }
  assertRegistration(clientId: string, attempt: number): void {
    if (this.registrationAttempts.get(clientId) !== attempt)
      throw Object.assign(
        new DaemonForbiddenError("Client registration has changed"),
        { code: "PERMISSION_SCOPE_CHANGED" },
      );
  }

  supportsAutoReview(clientId: string): boolean {
    return this.clientViews.get(clientId)?.autoReview === true;
  }

  assertLevelSupported(
    clientId: string,
    level: UiSessionIndexEntry["permissionLevel"],
  ): void {
    if (level === "auto-review" && !this.supportsAutoReview(clientId))
      throw new DaemonForbiddenError(AUTO_REVIEW_UPGRADE);
  }

  sessionIndexForClient(
    clientId: string,
    sessions: readonly UiSessionIndexEntry[],
  ): readonly UiSessionIndexEntry[] {
    return this.supportsAutoReview(clientId)
      ? sessions
      : sessions.filter((s) => s.permissionLevel !== "auto-review");
  }

  isRegistered(clientId: string): boolean {
    return this.clientViews.has(clientId);
  }

  binding(clientId: string, permissionEpoch: string): UiPermissionBinding {
    const view = this.clientViews.get(clientId);
    if (!view)
      throw Object.assign(
        new DaemonForbiddenError("Client is not registered"),
        { code: "CLIENT_NOT_REGISTERED" },
      );
    return {
      permissionEpoch,
      rootSessionId: view.activeSessionId ?? null,
      bindingGeneration: view.bindingGeneration,
    };
  }

  assertBinding(
    clientId: string,
    expected: UiPermissionBinding,
    permissionEpoch: string,
  ): void {
    const current = this.binding(clientId, permissionEpoch);
    if (
      current.permissionEpoch !== expected.permissionEpoch ||
      current.rootSessionId !== expected.rootSessionId ||
      current.bindingGeneration !== expected.bindingGeneration
    )
      throw Object.assign(
        new DaemonForbiddenError("Permission scope has changed"),
        { code: "PERMISSION_SCOPE_CHANGED" },
      );
  }

  selectSession(
    clientId: string,
    sessionId: string | null,
    expectedGeneration: number,
  ): void {
    const view = this.clientViews.get(clientId);
    if (view?.bindingGeneration !== expectedGeneration)
      throw Object.assign(
        new DaemonForbiddenError("Session selection has changed"),
        { code: "PERMISSION_SCOPE_CHANGED" },
      );
    this.provisionalPromptBindings.delete(clientId);
    view.activeSessionId = sessionId;
    delete view.draftPermission;
    view.subagentWatchAdmission += 1;
    view.subagentWatchSequence = 0;
    view.explicitSubagentWatchSequence = false;
    view.pendingSubagentWatch = undefined;
    view.cancelledSubagentWatchIds.clear();
    this.clearSubagentWatch(view);
    view.pendingSessionId = undefined;
    this.advanceBinding(clientId, view);
  }

  /** Root sessions currently bound (or being bound) by other live clients. */
  sessionIdsBoundByOtherClients(clientId: string): readonly string[] {
    const ids = new Set<string>();
    for (const [otherId, view] of this.clientViews) {
      if (
        otherId === clientId ||
        (this.disconnectedClientIds.has(otherId) &&
          !this.hasPendingSessionOperation(otherId))
      )
        continue;
      if (view.activeSessionId) ids.add(view.activeSessionId);
      if (view.pendingSessionId) ids.add(view.pendingSessionId);
    }
    return [...ids];
  }

  /** Candidate occupancy ends before retained command/interaction routing does. */
  setClientSessionOccupancy(clientId: string, occupied: boolean): void {
    if (occupied) this.disconnectedClientIds.delete(clientId);
    else this.disconnectedClientIds.add(clientId);
  }

  projectSnapshot(clientId: string, snapshot: UiSnapshot): UiSnapshot {
    const projected = projectSnapshotForClient(
      snapshot,
      this.clientViews.get(clientId),
    );
    if (this.supportsAutoReview(clientId)) return projected;
    this.assertLevelSupported(clientId, projected.permission?.level);
    return {
      ...projected,
      sessions: projected.sessions.filter(
        (s) => s.permissionLevel !== "auto-review",
      ),
    };
  }

  watchSubagentConversation(
    clientId: string,
    expected: UiPermissionBinding,
    epoch: string,
    subagentId: string,
    watchId: string,
  ): UiSubagentConversationSelection {
    this.assertBinding(clientId, expected, epoch);
    if (expected.rootSessionId === null)
      throw new DaemonForbiddenError("No root session selected");
    const selection: UiSubagentConversationSelection = {
      rootSessionId: expected.rootSessionId,
      subagentId,
      runtimeEpoch: epoch,
      bindingGeneration: expected.bindingGeneration,
      watchId,
    };
    const view = this.clientViews.get(clientId);
    if (!view) throw new DaemonForbiddenError("Client is not registered");
    this.clearSubagentWatch(view);
    view.watchedSubagent = selection;
    return selection;
  }

  unwatchSubagentConversation(
    clientId: string,
    watchId: string,
    subagentId?: string,
  ): void {
    const view = this.clientViews.get(clientId);
    if (view) {
      view.cancelledSubagentWatchIds.add(watchId);
      if (view.cancelledSubagentWatchIds.size > 64) {
        const oldest = view.cancelledSubagentWatchIds.values().next().value;
        if (oldest !== undefined) view.cancelledSubagentWatchIds.delete(oldest);
      }
    }
    if (
      view?.pendingSubagentWatch?.watchId === watchId &&
      (subagentId === undefined ||
        view.pendingSubagentWatch.subagentId === subagentId)
    ) {
      view.subagentWatchAdmission += 1;
      view.pendingSubagentWatch = undefined;
    }
    if (
      view?.watchedSubagent?.watchId === watchId &&
      (subagentId === undefined ||
        view.watchedSubagent.subagentId === subagentId)
    ) {
      this.clearSubagentWatch(view);
    }
  }

  currentSubagentWatchId(clientId: string): string | undefined {
    return this.clientViews.get(clientId)?.watchedSubagent?.watchId;
  }

  canAccessPrompt(
    clientId: string,
    snapshot: UiSnapshot,
    promptId: string,
  ): boolean {
    return this.accessiblePrompt(clientId, snapshot, promptId) !== undefined;
  }

  accessiblePrompt(
    clientId: string,
    snapshot: UiSnapshot,
    promptId: string,
  ): UiPromptSubmission | undefined {
    return projectSnapshotForClient(
      snapshot,
      this.clientViews.get(clientId),
    ).prompts?.find((prompt) => prompt.promptId === promptId);
  }

  isSelectedSessionOccupied(clientId: string): boolean {
    const sessionId = this.clientViews.get(clientId)?.activeSessionId;
    return (
      typeof sessionId === "string" &&
      this.ownership.isOccupiedFor(clientId, sessionId)
    );
  }

  sessionInteraction(interactionId: string): SessionQuestion | undefined {
    return this.sessionInteractions.get(interactionId);
  }

  settleSessionInteraction(interactionId: string): void {
    const entry = this.sessionInteractions.get(interactionId);
    if (!entry) return;
    this.sessionInteractions.delete(interactionId);
    this.ownership.setInteraction(entry.sessionId, interactionId, false);
  }

  pendingSessionInteractions(
    clientId: string,
  ): readonly InteractionRequestedEvent[] {
    const selected = this.clientViews.get(clientId)?.activeSessionId;
    return [...this.sessionInteractions.values()]
      .filter((entry) => entry.sessionId === selected)
      .map(({ sessionId: _sessionId, ...event }) => event);
  }

  preparePromptSubmit(
    clientId: string,
    options: SubmitPromptOptions | undefined,
    createSessionId: () => string,
  ): PreparedPromptSubmit {
    const view = this.clientViews.get(clientId);
    let submitOptions = optionsForClientSubmit(options, view);
    if (submitOptions?.sessionId !== undefined && view !== undefined) {
      // Concurrent first sends share the choices captured when their draft acquired an ID.
      const pending = this.provisionalPromptBindings.get(clientId);
      const initialPermission =
        pending?.sessionId === submitOptions.sessionId
          ? pending.initialPermission
          : undefined;
      const initialWorkspaces =
        pending?.sessionId === submitOptions.sessionId
          ? pending.initialWorkspaces
          : undefined;
      if (
        pending &&
        (initialWorkspaces?.ssh || submitOptions.initialWorkspaces?.ssh) &&
        JSON.stringify(initialWorkspaces?.ssh) !==
          JSON.stringify(submitOptions.initialWorkspaces?.ssh)
      ) {
        throw new DaemonForbiddenError("The device changed during first send");
      }
      if (
        submitOptions.initialWorkspaces?.ssh &&
        view.activeSessionId !== submitOptions.sessionId
      )
        throw new DaemonForbiddenError(
          "SSH directory selections require a new session",
        );
      if (
        pending &&
        !submitOptions.initialWorkspaces?.ssh &&
        (initialWorkspaces || submitOptions.initialWorkspaces)
      ) {
        const { initialWorkspaces: _previous, ...rest } = submitOptions;
        submitOptions = initialWorkspaces
          ? { ...rest, initialWorkspaces }
          : rest;
      }
      if (initialPermission || submitOptions.initialPermission) {
        const { initialPermission: _ignored, ...rest } = submitOptions;
        submitOptions = initialPermission
          ? { ...rest, initialPermission }
          : rest;
      }
      if (view.activeSessionId !== submitOptions.sessionId) {
        delete view.draftPermission;
        this.provisionalPromptBindings.delete(clientId);
        this.clearSubagentWatch(view);
        this.advanceBinding(clientId, view);
        view.pendingSessionId = undefined;
      }
      view.activeSessionId = submitOptions.sessionId;
    } else if (view?.activeSessionId === null) {
      const previousSessionId = view.activeSessionId;
      const previousPendingSessionId = view.pendingSessionId;
      const sessionId = createSessionId();
      const initialPermission = {
        ...view.draftPermission,
        ...options?.initialPermission,
      };
      submitOptions = {
        ...options,
        sessionId,
        ...(isUiInitialPermission(initialPermission)
          ? { initialPermission }
          : {}),
      };
      view.activeSessionId = sessionId;
      this.clearSubagentWatch(view);
      this.advanceBinding(clientId, view);
      view.pendingSessionId = sessionId;
      this.provisionalPromptBindings.set(clientId, {
        view,
        previousSessionId,
        previousPendingSessionId,
        initialWorkspaces: submitOptions.initialWorkspaces,
        initialPermission: submitOptions.initialPermission,
        sessionId,
        generation: view.bindingGeneration,
        remaining: 0,
      });
    }
    const provisional = this.provisionalPromptBindings.get(clientId);
    if (provisional) provisional.remaining += 1;
    let settled = false;
    return {
      finishAdmission: (accepted): void => {
        if (settled || !provisional) return;
        settled = true;
        provisional.remaining -= 1;
        if (this.provisionalPromptBindings.get(clientId) !== provisional)
          return;
        if (!accepted && provisional.remaining > 0) return;
        this.provisionalPromptBindings.delete(clientId);
        if (
          this.clientViews.get(clientId) !== provisional.view ||
          provisional.view.bindingGeneration !== provisional.generation ||
          provisional.view.activeSessionId !== provisional.sessionId
        )
          return;
        if (accepted) delete provisional.view.draftPermission;
        if (!accepted) {
          provisional.view.activeSessionId = provisional.previousSessionId;
          this.clearSubagentWatch(provisional.view);
          provisional.view.pendingSessionId =
            provisional.previousPendingSessionId;
        }
        // Commit and rollback both publish a fresh identity; never reuse the provisional generation.
        this.advanceBinding(clientId, provisional.view);
      },
      ...(submitOptions === undefined ? {} : { options: submitOptions }),
      ...(submitOptions?.sessionId === undefined
        ? {}
        : { sessionId: submitOptions.sessionId }),
    };
  }

  isPromptBindingProvisional(clientId: string): boolean {
    return this.provisionalPromptBindings.has(clientId);
  }

  prepareCommandInvocation(
    clientId: string,
    invocation: ExecuteCommandInvocation,
  ): ExecuteCommandInvocation {
    if (
      invocation.commandId === "permission" ||
      invocation.commandId === "mode.toggle"
    ) {
      const view = this.clientViews.get(clientId);
      if (
        !view ||
        !invocation.sessionId ||
        invocation.sessionId !== view.activeSessionId
      )
        throw new DaemonForbiddenError(
          "Permission command requires the bound session",
        );
      this.permissionInvocations.add(invocation.clientInvocationId);
    }
    const prepared = commandInvocationForClient(
      invocation,
      this.clientViews.get(clientId),
    );
    if (typeof prepared.clientInvocationId === "string") {
      this.commandOwnersByInvocationId.set(
        prepared.clientInvocationId,
        clientId,
      );
      const view = this.clientViews.get(clientId);
      if (view)
        this.commandBindingGenerations.set(
          prepared.clientInvocationId,
          view.bindingGeneration,
        );
    }
    return prepared;
  }

  promptStarted(item: DaemonPromptItem): void {
    this.activePrompts.add(item);
  }

  promptSettled(item: DaemonPromptItem): void {
    this.activePrompts.delete(item);
  }

  private soleActivePrompt(): DaemonPromptItem | undefined {
    return this.activePrompts.size === 1
      ? this.activePrompts.values().next().value
      : undefined;
  }

  observeEvent(event: UiEvent): void {
    this.ownership.observe(event);
    switch (event.type) {
      case "session.updated":
        for (const view of this.clientViews.values()) {
          if (view.pendingSessionId === event.session.id) {
            view.pendingSessionId = undefined;
          }
        }
        return;
      case "command.started": {
        const owner = this.commandOwnersByInvocationId.get(
          event.command.clientInvocationId,
        );
        if (owner !== undefined) {
          this.commandOwnersByRunId.set(event.command.commandRunId, owner);
          this.commandRunsByInvocationId.set(
            event.command.clientInvocationId,
            event.command.commandRunId,
          );
        }
        return;
      }
      case "command.result.delivered": {
        const owner = this.commandOwnerForEvent(event);
        const selectedSessionId = selectedSessionIdFromCommandAction(
          event.action,
        );
        if (
          owner !== undefined &&
          selectedSessionId !== undefined &&
          this.commandBindingGenerations.get(event.clientInvocationId) ===
            this.clientViews.get(owner)?.bindingGeneration
        ) {
          this.setClientActiveSession(owner, selectedSessionId);
        }
        return;
      }
      case "command.failed":
        return;
      case "interaction.requested": {
        const ownerClientId = this.interactionOwnerForEvent(event);
        if (ownerClientId !== undefined) {
          this.interactionResponseStates.set(event.request.interactionId, {
            kind: "owned",
            ...(event.request.clientInvocationId &&
            this.permissionInvocations.has(event.request.clientInvocationId)
              ? {
                  bindingGeneration: this.commandBindingGenerations.get(
                    event.request.clientInvocationId,
                  ),
                }
              : {}),
            ownerClientId,
          });
        } else if (
          event.request.sessionId !== undefined &&
          event.request.clientInvocationId === undefined
        ) {
          const { sessionId, interactionId } = event.request;
          this.sessionInteractions.set(interactionId, { ...event, sessionId });
          this.ownership.setInteraction(sessionId, interactionId, true);
        }
        return;
      }
      case "interaction.resolved":
        this.settleSessionInteraction(event.interactionId);
        this.interactionResponseStates.delete(event.interactionId);
        return;
      case "runtime.updated": {
        // A legacy producer may publish status before its first run.updated.
        // Infer an owner only while exactly one prompt can account for that run.
        if (event.status.kind === "running") {
          const runId = event.status.runId;
          if (event.sessionId)
            this.runSessionIdsByRunId.set(runId, event.sessionId);
          else if (
            event.sessionId === undefined &&
            !this.runSessionIdsByRunId.has(runId)
          ) {
            const prompt = this.soleActivePrompt();
            if (prompt?.sessionId)
              this.runSessionIdsByRunId.set(runId, prompt.sessionId);
            if (prompt) this.runOwnersByRunId.set(runId, prompt.clientId);
          }
        }
        return;
      }
      case "run.updated": {
        this.runSessionIdsByRunId.set(event.run.id, event.run.sessionId);
        if (
          event.run.status.kind !== "running" &&
          event.run.status.kind !== "waiting-for-permission"
        ) {
          this.runOwnersByRunId.delete(event.run.id);
        }
        return;
      }
      default:
        return;
    }
  }

  routeEventForClient(event: UiEvent, clientId: string): UiEvent | undefined {
    const view = this.clientViews.get(clientId);

    if (
      event.type === "subagent.instances.invalidated" ||
      event.type === "shell-jobs.invalidated"
    )
      return view?.activeSessionId === event.rootSessionId ? event : undefined;

    if (
      event.type === "subagent.conversation.changed" ||
      event.type === "subagent.conversation.unavailable"
    ) {
      const watch = view?.watchedSubagent;
      if (!view || !watch) return undefined;
      return watch.rootSessionId === view.activeSessionId &&
        watch.rootSessionId === event.rootSessionId &&
        watch.subagentId === event.subagentId &&
        watch.bindingGeneration === view.bindingGeneration
        ? { ...event, watchId: watch.watchId }
        : undefined;
    }

    if (event.type === "snapshot.replaced") {
      return {
        ...event,
        snapshot: projectSnapshotForClient(event.snapshot, view),
      };
    }

    if (event.type === "runtime.updated") {
      return this.runtimeEventBelongsToClient(event, clientId)
        ? event
        : undefined;
    }

    if (
      event.type === "command.started" ||
      event.type === "command.result.delivered" ||
      event.type === "command.failed"
    ) {
      return this.commandEventBelongsToClient(event, clientId)
        ? event
        : undefined;
    }

    if (
      event.type === "interaction.requested" ||
      event.type === "interaction.resolved"
    ) {
      return this.interactionEventBelongsToClient(event, clientId)
        ? event
        : undefined;
    }

    const sessionId = sessionIdForEvent(event);
    if (sessionId === undefined || view === undefined) {
      return event;
    }
    return view.activeSessionId === sessionId ? event : undefined;
  }

  afterEventBroadcast(_event: UiEvent): void {
    // Result/failure events are nonterminal. The request releases ownership
    // after the awaited handler has handed every synchronous event to routing.
  }

  completeCommandInvocation(clientInvocationId: string): void {
    const runId = this.commandRunsByInvocationId.get(clientInvocationId);
    this.permissionInvocations.delete(clientInvocationId);
    this.commandOwnersByInvocationId.delete(clientInvocationId);
    this.commandBindingGenerations.delete(clientInvocationId);
    this.commandRunsByInvocationId.delete(clientInvocationId);
    if (runId !== undefined) this.commandOwnersByRunId.delete(runId);
  }

  disconnectClient(clientId: string): readonly string[] {
    this.disconnectedClientIds.add(clientId);
    this.ownership.release(clientId);
    const view = this.clientViews.get(clientId);
    if (view) {
      view.subagentWatchAdmission += 1;
      view.pendingSubagentWatch = undefined;
      view.cancelledSubagentWatchIds.clear();
      this.clearSubagentWatch(view);
    }
    const interactionIds: string[] = [];
    for (const [invocationId, owner] of this.commandOwnersByInvocationId) {
      if (owner === clientId) {
        this.completeCommandInvocation(invocationId);
        this.commandBindingGenerations.delete(invocationId);
      }
    }
    for (const [runId, owner] of this.commandOwnersByRunId) {
      if (owner === clientId) {
        this.commandOwnersByRunId.delete(runId);
      }
    }
    for (const [runId, owner] of this.runOwnersByRunId) {
      if (owner === clientId) {
        this.runOwnersByRunId.delete(runId);
      }
    }
    for (const [interactionId, state] of this.interactionResponseStates) {
      if (state.ownerClientId === clientId) {
        if (state.kind !== "consumed") {
          interactionIds.push(interactionId);
        }
        this.interactionResponseStates.delete(interactionId);
      }
    }
    return interactionIds;
  }

  resetRuntimeState(): void {
    this.permissionInvocations.clear();
    this.commandOwnersByInvocationId.clear();
    this.commandOwnersByRunId.clear();
    this.commandRunsByInvocationId.clear();
    this.commandBindingGenerations.clear();
    this.provisionalPromptBindings.clear();
    this.activePrompts.clear();
    this.runOwnersByRunId.clear();
    this.runSessionIdsByRunId.clear();
    this.interactionResponseStates.clear();
    this.sessionInteractions.clear();
    this.ownership.clear();
  }

  claimInteractionResponse(
    interactionId: string,
    clientId: string,
    createClaimToken: () => string = randomUUID,
  ): InteractionResponseClaim | undefined {
    const state = this.interactionResponseStates.get(interactionId);
    if (state?.kind !== "owned" || state.ownerClientId !== clientId) {
      return undefined;
    }
    if (
      state.bindingGeneration !== undefined &&
      this.clientViews.get(clientId)?.bindingGeneration !==
        state.bindingGeneration
    )
      return undefined;
    const claimToken = createClaimToken();
    this.interactionResponseStates.set(interactionId, {
      ...state,
      claimToken,
      kind: "claimed",
      ownerClientId: state.ownerClientId,
    });
    return {
      claimToken,
      ...(state.bindingGeneration !== undefined && {
        permissionSessionId:
          this.clientViews.get(clientId)?.activeSessionId ?? undefined,
      }),
    };
  }

  releaseInteractionClaim(interactionId: string, claimToken: string): boolean {
    const state = this.interactionResponseStates.get(interactionId);
    if (state?.kind !== "claimed" || state.claimToken !== claimToken) {
      return false;
    }
    this.interactionResponseStates.set(interactionId, {
      kind: "owned",
      bindingGeneration: state.bindingGeneration,
      ownerClientId: state.ownerClientId,
    });
    return true;
  }

  consumeInteractionClaim(interactionId: string, claimToken: string): boolean {
    const state = this.interactionResponseStates.get(interactionId);
    if (state?.kind !== "claimed" || state.claimToken !== claimToken) {
      return false;
    }
    this.interactionResponseStates.set(interactionId, {
      kind: "consumed",
      ownerClientId: state.ownerClientId,
    });
    return true;
  }

  private commandEventBelongsToClient(
    event: Extract<
      UiEvent,
      {
        type: "command.started" | "command.result.delivered" | "command.failed";
      }
    >,
    clientId: string,
  ): boolean {
    const owner =
      event.type === "command.started"
        ? this.commandOwnersByInvocationId.get(event.command.clientInvocationId)
        : this.commandOwnerForEvent(event);
    return owner === clientId;
  }

  private runtimeEventBelongsToClient(
    event: Extract<UiEvent, { type: "runtime.updated" }>,
    clientId: string,
  ): boolean {
    let sessionId = event.sessionId;
    const runId =
      event.status.kind === "running" ? event.status.runId : undefined;
    if (sessionId === undefined && runId)
      sessionId = this.runSessionIdsByRunId.get(runId);
    if (sessionId !== undefined)
      return this.clientViews.get(clientId)?.activeSessionId === sessionId;
    const owner = runId && this.runOwnersByRunId.get(runId);
    if (owner) return owner === clientId;
    const prompt = this.soleActivePrompt();
    return prompt?.sessionId
      ? this.clientViews.get(clientId)?.activeSessionId === prompt.sessionId
      : prompt?.clientId === clientId;
  }

  private interactionEventBelongsToClient(
    event: Extract<
      UiEvent,
      { type: "interaction.requested" | "interaction.resolved" }
    >,
    clientId: string,
  ): boolean {
    const owner = this.interactionOwnerForEvent(event);
    if (owner !== undefined) return owner === clientId;
    const view = this.clientViews.get(clientId);
    const sessionId =
      event.type === "interaction.requested"
        ? this.sessionInteractions.get(event.request.interactionId)?.sessionId
        : undefined;
    return !view || !sessionId || view.activeSessionId === sessionId;
  }

  private interactionOwnerForEvent(
    event: Extract<
      UiEvent,
      { type: "interaction.requested" | "interaction.resolved" }
    >,
  ): string | undefined {
    const clientInvocationId =
      event.type === "interaction.requested"
        ? event.request.clientInvocationId
        : event.clientInvocationId;
    const commandRunId =
      event.type === "interaction.requested"
        ? event.request.commandRunId
        : event.commandRunId;
    return (
      (clientInvocationId === undefined
        ? undefined
        : this.commandOwnersByInvocationId.get(clientInvocationId)) ??
      this.commandOwnersByRunId.get(commandRunId)
    );
  }

  private commandOwnerForEvent(
    event: Extract<
      UiEvent,
      { type: "command.result.delivered" | "command.failed" }
    >,
  ): string | undefined {
    return (
      this.commandOwnersByInvocationId.get(event.clientInvocationId) ??
      this.commandOwnersByRunId.get(event.commandRunId)
    );
  }

  private setClientActiveSession(clientId: string, sessionId: string): void {
    const view = this.clientViews.get(clientId);
    if (view === undefined) {
      return;
    }
    this.provisionalPromptBindings.delete(clientId);
    view.activeSessionId = sessionId;
    delete view.draftPermission;
    this.clearSubagentWatch(view);
    this.advanceBinding(clientId, view);
    view.pendingSessionId = undefined;
  }
}

export async function respondInteractionForClient(input: {
  readonly backend: UiBackendClient;
  readonly clientId: string;
  readonly clientViews: DaemonClientViewCoordinator;
  readonly interactionId: string;
  readonly response: Parameters<UiBackendClient["respondInteraction"]>[1];
}): Promise<void> {
  const { backend, clientId, clientViews, interactionId, response } = input;
  const question = clientViews.sessionInteraction(interactionId);
  if (question) {
    if (
      clientViews.isRegistered(clientId) &&
      clientViews.binding(clientId, "").rootSessionId !== question.sessionId
    )
      throw new DaemonForbiddenError("Interaction belongs to another session");
    return clientViews.ownership.operate(
      clientId,
      question.sessionId,
      async () => {
        if (clientViews.sessionInteraction(interactionId) !== question)
          throw new DaemonForbiddenError("Interaction was already answered");
        await backend.respondInteraction(interactionId, response);
        clientViews.settleSessionInteraction(interactionId);
      },
    );
  }
  const claim = input.clientViews.claimInteractionResponse(
    input.interactionId,
    input.clientId,
  );
  if (claim === undefined) {
    throw new DaemonForbiddenError(
      "Interaction is unknown, already answered, or owned by another client",
    );
  }
  try {
    // A second client may have changed levels while this picker was open.
    if (
      claim.permissionSessionId &&
      input.response.kind === "accepted" &&
      !input.clientViews.supportsAutoReview(input.clientId)
    ) {
      const sessions = await input.backend.getSessionIndex();
      const current = sessions.find((s) => s.id === claim.permissionSessionId);
      if (
        current?.permissionLevel === "auto-review" ||
        input.response.choiceId === "auto-review"
      ) {
        await input.backend.respondInteraction(input.interactionId, {
          kind: "cancelled",
          reason: "dismissed",
        });
        throw new DaemonForbiddenError(AUTO_REVIEW_UPGRADE);
      }
    }
    const respond = (): Promise<void> =>
      backend.respondInteraction(interactionId, response);
    // This answer changes the session; opening its picker did not claim it.
    if (claim.permissionSessionId && response.kind === "accepted")
      await clientViews.ownership.operate(
        clientId,
        claim.permissionSessionId,
        respond,
      );
    else await respond();
    input.clientViews.consumeInteractionClaim(
      input.interactionId,
      claim.claimToken,
    );
  } catch (error) {
    if (
      error instanceof SessionOccupiedError ||
      (isRecord(error) && error.code === "INVALID_INTERACTION_RESPONSE")
    ) {
      input.clientViews.releaseInteractionClaim(
        input.interactionId,
        claim.claimToken,
      );
    } else {
      input.clientViews.consumeInteractionClaim(
        input.interactionId,
        claim.claimToken,
      );
    }
    throw error;
  }
}
