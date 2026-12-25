import { scopeChanged } from "../files/errors.js";
import type {
  UiSubagentInstanceQuery,
  UiSubagentInstanceSnapshot,
  UiSubagentStopInput,
  UiSubagentStopResult,
  UiSubagentQuery,
  UiSubagentExecutionList,
  UiSubagentExecutionView,
  UiSubagentConversationQuery,
  UiSubagentConversationView,
  UiSubagentConversationSelection,
  UiSubagentConversationUnwatchQuery,
} from "ohbaby-sdk";
import type {
  UiBackendClient,
  UiPermissionBinding,
  UiPromptReceiptQuery,
  UiPromptReceiptResult,
  UiSessionControl,
  UiSessionHistory,
  UiSessionHistoryQuery,
  UiSessionIndexEntry,
  UiSessionRecoveryClient,
  UiSessionScope,
  UiSessionView,
} from "ohbaby-sdk";
import type { DaemonClientViewCoordinator } from "./client-view.js";
import { createHash, randomUUID } from "node:crypto";
import type { UiWorkspaceSelection } from "ohbaby-sdk";
import { permissionError, validateRoot } from "./permission-access.js";

export function sessionRecoveryCapability(
  backend: UiBackendClient,
  epoch: string,
): {
  runtimeEpoch: string;
  sessionRecoveryVersion: number;
  subagentConversationVersion: number;
} {
  return {
    runtimeEpoch: epoch,
    subagentConversationVersion:
      typeof backend.getSubagentConversationView === "function" ? 1 : 0,
    sessionRecoveryVersion: [
      backend.getSessionView,
      backend.getSessionHistory,
      backend.getSessionControl,
      backend.getPromptReceipt,
    ].every((method) => typeof method === "function")
      ? 1
      : 0,
  };
}
function requiredSource(backend: UiBackendClient): UiSessionRecoveryClient {
  if (sessionRecoveryCapability(backend, "").sessionRecoveryVersion !== 1)
    throw Object.assign(
      new Error("Backend does not support source session recovery"),
      { code: "SESSION_RECOVERY_UNSUPPORTED" },
    );
  return backend as UiBackendClient & UiSessionRecoveryClient;
}
type ParsedSessionQuery = UiSessionHistoryQuery &
  UiPromptReceiptQuery & {
    readonly runtimeEpoch: string;
    readonly bindingGeneration: number;
  };

export function parseSessionQuery(
  value: unknown,
  receipt = false,
): ParsedSessionQuery {
  const input =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  if (
    typeof input.runtimeEpoch !== "string" ||
    input.runtimeEpoch.length === 0 ||
    !Number.isSafeInteger(input.bindingGeneration) ||
    (input.bindingGeneration as number) < 1 ||
    (!receipt && (typeof input.sessionId !== "string" || !input.sessionId)) ||
    (input.sessionId !== undefined &&
      (typeof input.sessionId !== "string" || !input.sessionId)) ||
    (receipt &&
      (typeof input.clientRequestId !== "string" || !input.clientRequestId)) ||
    (input.before !== undefined &&
      (typeof input.before !== "string" || input.before.length > 4096)) ||
    (input.anchorMessageId !== undefined &&
      (typeof input.anchorMessageId !== "string" ||
        !input.anchorMessageId ||
        input.before !== undefined)) ||
    (input.limit !== undefined &&
      (!Number.isInteger(input.limit) ||
        (input.anchorMessageId === undefined &&
          ((input.limit as number) < 1 || (input.limit as number) > 200))))
  )
    throw Object.assign(
      new Error("Invalid session recovery query or missing binding"),
      { code: "INVALID_SESSION_QUERY" },
    );
  // SAFETY: every field of ParsedSessionQuery was checked above.
  return input as unknown as ParsedSessionQuery;
}
interface Access {
  readonly backend: UiBackendClient;
  readonly views: DaemonClientViewCoordinator;
  readonly clientId: string;
  readonly epoch: string;
}
function capture(
  input: Access,
  query: { runtimeEpoch?: string; bindingGeneration?: number },
): UiPermissionBinding {
  const binding = input.views.binding(input.clientId, input.epoch);
  if (
    query.runtimeEpoch !== binding.permissionEpoch ||
    query.bindingGeneration !== binding.bindingGeneration
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Session binding has changed",
    );
  return binding;
}
function recheck(input: Access, binding: UiPermissionBinding): void {
  try {
    input.views.assertBinding(input.clientId, binding, input.epoch);
  } catch {
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Session binding has changed",
    );
  }
}
/** A Files request is admitted, and its results delivered, between committed Moves. */
export async function sessionFilesForClient<T>(
  input: Access & {
    readonly query: UiSessionScope;
    readonly draft?: UiWorkspaceSelection;
    /** Only the initial scope lookup may request the current generation. */
    readonly fileGeneration?: string;
    readonly generations: Pick<
      import("../files/generation.js").FileGenerationRegistry,
      "whenSettled" | "isCurrent" | "current"
    >;
    readonly run: (
      check: () => Promise<void>,
      fileGeneration: string,
      sessionWorkspace: string | null,
      remote: boolean,
    ) => Promise<T>;
    readonly discard?: (result: T) => void | Promise<void>;
  },
): Promise<T> {
  const binding = capture(input, input.query);
  const { sessionId } = input.query;
  if (input.draft) {
    if (sessionId !== "draft" || binding.rootSessionId !== null)
      throw permissionError(
        "SESSION_SCOPE_CHANGED",
        "Files require the current draft",
      );
    // No session row, watch or server registry is needed for a draft. Selections
    // still have to be authorised separately on every request.
    const { workspaceDirectory, additionalWorkspaceDirectories, ssh } =
      input.draft;
    const generation = createHash("sha256")
      .update(
        JSON.stringify([
          binding,
          input.clientId,
          workspaceDirectory,
          additionalWorkspaceDirectories,
          ssh,
        ]),
      )
      .digest("base64url");
    if (
      input.fileGeneration !== undefined &&
      input.fileGeneration !== generation
    )
      throw scopeChanged();
    const check = (): Promise<void> => {
      recheck(input, binding);
      return Promise.resolve();
    };
    const result = await input.run(
      check,
      generation,
      workspaceDirectory,
      !!ssh,
    );
    try {
      await check();
      return result;
    } catch (error) {
      await input.discard?.(result);
      throw error;
    }
  }
  if (binding.rootSessionId !== sessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Files are restricted to the selected root session",
    );
  const validateFileRoot = async (): Promise<UiSessionIndexEntry> => {
    const session = await validateRoot(input.backend, sessionId);
    if (!session || session.isSideChat)
      throw permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Files require a root session",
      );
    return session;
  };
  const issueGeneration = async (): Promise<string> => {
    await validateFileRoot();
    return input.generations.whenSettled(sessionId, () => {
      recheck(input, binding);
      return input.generations.current(sessionId);
    });
  };
  const generation = input.fileGeneration ?? (await issueGeneration());
  const assertCurrent = (): void => {
    recheck(input, binding);
    if (!input.generations.isCurrent(sessionId, generation))
      throw scopeChanged();
  };
  const check = (): Promise<void> =>
    input.generations.whenSettled(sessionId, assertCurrent);
  const session = await input.generations.whenSettled(
    sessionId,
    validateFileRoot,
  );
  const result = await input.generations.whenSettled(sessionId, () => {
    assertCurrent();
    return input.run(
      check,
      generation,
      session.workspaceDirectory ?? null,
      !!session.remoteWorkspace,
    );
  });
  try {
    const current = await validateFileRoot();
    if (!!session.remoteWorkspace !== !!current.remoteWorkspace)
      throw scopeChanged();
    await check();
    return result;
  } catch (error) {
    try {
      await input.discard?.(result);
    } catch {
      // Cleanup errors must not replace the scope error returned to the client.
    }
    throw error;
  }
}

export async function readBoundSession<T>(
  input: Access & { readonly query: UiSessionScope },
  read: () => Promise<T>,
): Promise<{ readonly result: T; readonly binding: UiPermissionBinding }> {
  const binding = capture(input, input.query);
  if (binding.rootSessionId !== input.query.sessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Recovery is restricted to the selected root session",
    );
  await validateRoot(input.backend, input.query.sessionId);
  recheck(input, binding);
  const result = await read();
  recheck(input, binding);
  await validateRoot(input.backend, input.query.sessionId);
  recheck(input, binding);
  return { result, binding };
}

export async function sessionReadForClient(
  input: Access & {
    readonly query: UiSessionHistoryQuery;
    readonly kind: "getSessionView" | "getSessionHistory" | "getSessionControl";
  },
): Promise<UiSessionView | UiSessionHistory | UiSessionControl> {
  const source = requiredSource(input.backend);
  const { result, binding } = await readBoundSession<
    UiSessionView | UiSessionHistory | UiSessionControl
  >(input, () => source[input.kind](input.query));
  if ("session" in result)
    input.views.assertLevelSupported(
      input.clientId,
      result.session.permissionLevel,
    );
  const version = "version" in result ? result.version : result;
  if (
    version.runtimeEpoch !== input.epoch ||
    version.sessionId !== input.query.sessionId ||
    ("rootSessionId" in result &&
      result.rootSessionId !== input.query.sessionId)
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Source returned another session or runtime",
    );
  return { ...result, bindingGeneration: binding.bindingGeneration };
}
export async function receiptForClient(
  input: Access & { readonly query: UiPromptReceiptQuery },
): Promise<UiPromptReceiptResult> {
  const source = requiredSource(input.backend);
  const binding = capture(input, input.query);
  // Receipt recovery may refer to the original root after the UI has selected another.
  // Its authorization is the registered workspace and validated root, never the request ID.
  if (input.query.sessionId !== undefined)
    await validateRoot(input.backend, input.query.sessionId);
  recheck(input, binding);
  const result = await source.getPromptReceipt(input.query);
  recheck(input, binding);
  if (
    result.runtimeEpoch !== input.epoch ||
    result.clientRequestId !== input.query.clientRequestId ||
    (result.receipt &&
      result.receipt.clientRequestId !== input.query.clientRequestId) ||
    (result.receipt &&
      input.query.sessionId !== undefined &&
      result.receipt.sessionId !== input.query.sessionId)
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Receipt does not match its query scope",
    );
  if (result.receipt)
    await validateRoot(input.backend, result.receipt.sessionId);
  recheck(input, binding);
  return { ...result, bindingGeneration: binding.bindingGeneration };
}
export async function abortForClient(
  input: Access & { readonly query: UiSessionScope; readonly runId: string },
): Promise<void> {
  capture(input, input.query);
  return input.views.ownership.operate(
    input.clientId,
    input.query.sessionId,
    () => abortOwnedRun(input),
  );
}
async function abortOwnedRun(
  input: Access & { readonly query: UiSessionScope; readonly runId: string },
): Promise<void> {
  const binding = capture(input, input.query);
  const control = (await sessionReadForClient({
    ...input,
    kind: "getSessionControl",
  })) as UiSessionControl;
  recheck(input, binding);
  if (control.runId !== input.runId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "The requested run is no longer the selected session's active run",
    );
  // Older backend implementations may return a boolean instead of rejecting.
  const abort: (runId: string) => Promise<unknown> =
    input.backend.abortRun.bind(input.backend);
  const result = await abort(input.runId);
  if (result === false)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "The requested run has already ended",
    );
}

/** A shared operation for REST, RPC and /new; index data stays separate from its outcome. */
export function createOrReuseClientSession(
  backend: Pick<UiBackendClient, "createSession">,
  views: DaemonClientViewCoordinator,
  clientId: string,
  epoch: string,
  options?: Parameters<UiBackendClient["createSession"]>[0],
): Promise<{
  session: Awaited<ReturnType<UiBackendClient["createSession"]>>;
  binding: UiPermissionBinding;
  changed: boolean;
  created: boolean;
}> {
  const previous = views.binding(clientId, epoch);
  if (
    options?.reuseSessionId &&
    options.reuseSessionId !== previous.rootSessionId
  )
    return Promise.reject(
      permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Reuse is restricted to the selected root session",
      ),
    );
  const key = JSON.stringify([clientId, previous, options ?? null]);
  return views.shareSessionCreation(key, async () => {
    const release = views.beginSessionOperation(clientId);
    const reuse = Boolean(
      options?.reuseSessionId ?? options?.reuseInactiveEmpty,
    );
    const excluded = new Set(
      options?.reuseInactiveEmpty?.excludeSessionIds ?? [],
    );
    try {
      for (let attempt = 0; attempt <= 3; attempt += 1) {
        views.assertBinding(clientId, previous, epoch);
        const protectedIds = views.protectedSessionIds();
        const exclusions = new Set([
          ...excluded,
          ...views.sessionIdsBoundByOtherClients(clientId),
          ...protectedIds,
        ]);
        const preferred =
          previous.rootSessionId &&
          !protectedIds.includes(previous.rootSessionId) &&
          !excluded.has(previous.rootSessionId)
            ? previous.rootSessionId
            : undefined;
        const admissionCheck = views.beginSessionAdmissionCheck();
        let session: Awaited<ReturnType<UiBackendClient["createSession"]>>;
        try {
          session = await backend.createSession(
            reuse
              ? {
                  ...(preferred ? { reuseSessionId: preferred } : {}),
                  ...(options?.reuseInactiveEmpty
                    ? {
                        reuseInactiveEmpty: {
                          excludeSessionIds: [...exclusions],
                        },
                      }
                    : {}),
                }
              : undefined,
          );
        } finally {
          admissionCheck.release();
        }
        views.assertBinding(clientId, previous, epoch);
        const created = session.created;
        if (reuse && typeof created !== "boolean")
          throw Object.assign(
            new Error(
              "Backend must report whether a reused session was created",
            ),
            { code: "SESSION_CREATION_CONTRACT" },
          );
        if (reuse && session.id !== preferred && exclusions.has(session.id))
          throw Object.assign(
            new Error("Backend returned an excluded session"),
            { code: "SESSION_CREATION_CONTRACT" },
          );
        const changed = session.id !== previous.rootSessionId;
        if (
          reuse &&
          (admissionCheck.changedSessionIds.has(session.id) ||
            views.protectedSessionIds().includes(session.id) ||
            (changed &&
              views
                .sessionIdsBoundByOtherClients(clientId)
                .includes(session.id)))
        ) {
          // Do not create a second row after a fresh result lost its admission window.
          if (created) throw sessionCreationConflict();
          // A started-and-finished admission can be absent from the pin set: re-read its persisted facts.
          if (
            views.sessionIdsBoundByOtherClients(clientId).includes(session.id)
          )
            excluded.add(session.id);
          continue;
        }
        if (changed)
          views.selectSession(clientId, session.id, previous.bindingGeneration);
        return {
          session,
          binding: views.binding(clientId, epoch),
          changed,
          created: created ?? true,
        };
      }
      throw sessionCreationConflict();
    } finally {
      release();
    }
  });
}

export function parseSessionCreationOptions(
  value: unknown,
): Parameters<UiBackendClient["createSession"]>[0] {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Object.assign(new Error("Invalid session creation options"), {
      code: "INVALID_SESSION_QUERY",
    });
  const input = value as Record<string, unknown>;
  const inactive = input.reuseInactiveEmpty;
  if (
    input.reuseSessionId !== undefined &&
    (typeof input.reuseSessionId !== "string" || !input.reuseSessionId)
  )
    throw Object.assign(new Error("Invalid preferred session"), {
      code: "INVALID_SESSION_QUERY",
    });
  let excludeSessionIds: string[] | undefined;
  if (inactive !== undefined) {
    if (
      !inactive ||
      typeof inactive !== "object" ||
      Array.isArray(inactive) ||
      !("excludeSessionIds" in inactive) ||
      !Array.isArray(inactive.excludeSessionIds) ||
      !inactive.excludeSessionIds.every(
        (id: unknown) => typeof id === "string" && id.length > 0,
      )
    )
      throw Object.assign(new Error("Invalid session exclusions"), {
        code: "INVALID_SESSION_QUERY",
      });
    excludeSessionIds = inactive.excludeSessionIds as string[];
  }
  return {
    ...(typeof input.reuseSessionId === "string"
      ? { reuseSessionId: input.reuseSessionId }
      : {}),
    ...(excludeSessionIds ? { reuseInactiveEmpty: { excludeSessionIds } } : {}),
  };
}

function sessionCreationConflict(): Error {
  return Object.assign(
    new Error("Session changed during creation; retry the request"),
    {
      code: "SESSION_CREATION_CONFLICT",
      retryable: true,
    },
  );
}

export async function subagentReadForClient(
  input: Access & {
    readonly query: UiSubagentQuery & { executionId?: string };
  },
): Promise<UiSubagentExecutionList | UiSubagentExecutionView> {
  const { query, backend } = input;
  parseSessionQuery({ ...query, sessionId: query.rootSessionId });
  if (
    query.executionId !== undefined &&
    (typeof query.executionId !== "string" || !query.executionId)
  )
    throw new Error("Invalid execution identity");
  const binding = capture(input, query);
  if (binding.rootSessionId !== query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Execution reads require the selected root session",
    );
  await validateRoot(backend, query.rootSessionId);
  recheck(input, binding);
  let result: UiSubagentExecutionList | UiSubagentExecutionView;
  if (query.executionId !== undefined) {
    if (!backend.getSubagentExecutionView)
      throw new Error("Subagent views are unavailable");
    result = await backend.getSubagentExecutionView({
      ...query,
      executionId: query.executionId,
    });
    if (
      result.execution.rootSessionId !== query.rootSessionId ||
      result.execution.executionId !== query.executionId
    )
      throw permissionError(
        "SESSION_SCOPE_CHANGED",
        "Execution scope mismatch",
      );
  } else {
    if (!backend.listSubagentExecutions)
      throw new Error("Subagent views are unavailable");
    result = await backend.listSubagentExecutions(query);
    if (
      result.executions.some(
        (record) => record.rootSessionId !== query.rootSessionId,
      )
    )
      throw permissionError(
        "SESSION_SCOPE_CHANGED",
        "Execution scope mismatch",
      );
  }
  recheck(input, binding);
  await validateRoot(backend, query.rootSessionId);
  recheck(input, binding);
  return result;
}

function validateConversationQuery(query: UiSubagentConversationQuery): void {
  parseSessionQuery({ ...query, sessionId: query.rootSessionId });
  if (
    typeof query.subagentId !== "string" ||
    query.subagentId.length === 0 ||
    (query.after !== undefined &&
      (typeof query.after !== "string" || query.after.length > 4096)) ||
    (query.anchorExecutionId !== undefined &&
      (typeof query.anchorExecutionId !== "string" ||
        query.anchorExecutionId.length === 0)) ||
    (query.watchId !== undefined &&
      (typeof query.watchId !== "string" ||
        query.watchId.length === 0 ||
        query.watchId.length > 128)) ||
    (query.watchSequence !== undefined &&
      (!Number.isSafeInteger(query.watchSequence) || query.watchSequence < 1))
  )
    throw Object.assign(new Error("Invalid subagent conversation query"), {
      code: "INVALID_SESSION_QUERY",
    });
}

async function authorizeSubagentInstance(
  input: Access,
  query: UiSubagentInstanceQuery,
): Promise<UiPermissionBinding> {
  parseSessionQuery({ ...query, sessionId: query.rootSessionId });
  const binding = capture(input, query);
  if (binding.rootSessionId !== query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Subagent access requires the selected root session",
    );
  await validateRoot(input.backend, query.rootSessionId);
  recheck(input, binding);
  query.signal?.throwIfAborted();
  return binding;
}

export async function subagentInstancesForClient(
  input: Access & { readonly query: UiSubagentInstanceQuery },
): Promise<UiSubagentInstanceSnapshot> {
  const binding = await authorizeSubagentInstance(input, input.query);
  if (!input.backend.listSubagentInstances)
    throw Object.assign(new Error("Subagent instances are unavailable"), {
      code: "SESSION_RECOVERY_UNSUPPORTED",
    });
  const result = await input.backend.listSubagentInstances(input.query);
  recheck(input, binding);
  await validateRoot(input.backend, input.query.rootSessionId);
  recheck(input, binding);
  if (
    result.rootSessionId !== input.query.rootSessionId ||
    result.runtimeEpoch !== input.epoch ||
    (result.complete as unknown) !== true ||
    !Number.isSafeInteger(result.revision) ||
    result.revision < 1 ||
    result.instances.some(
      (item) => item.rootSessionId !== input.query.rootSessionId,
    )
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Instance snapshot scope or version mismatch",
    );
  return { ...result, bindingGeneration: binding.bindingGeneration };
}

export async function stopSubagentForClient(
  input: Access & { readonly query: UiSubagentStopInput },
): Promise<UiSubagentStopResult> {
  const { query } = input;
  if (
    typeof query.subagentId !== "string" ||
    !query.subagentId.trim() ||
    typeof query.expectedExecutionId !== "string" ||
    !query.expectedExecutionId.trim()
  )
    throw Object.assign(
      new Error("Subagent and expected execution identities are required"),
      { code: "INVALID_SESSION_QUERY" },
    );
  const binding = await authorizeSubagentInstance(input, query);
  if (!input.backend.stopSubagent)
    throw Object.assign(new Error("Subagent controls are unavailable"), {
      code: "SESSION_RECOVERY_UNSUPPORTED",
    });
  const stop = input.backend.stopSubagent.bind(input.backend);
  const result = await input.views.ownership.operate(
    input.clientId,
    query.rootSessionId,
    () => {
      recheck(input, binding);
      return stop(query);
    },
  );
  recheck(input, binding);
  if (
    result.rootSessionId !== query.rootSessionId ||
    result.subagentId !== query.subagentId ||
    result.expectedExecutionId !== query.expectedExecutionId ||
    result.instance.rootSessionId !== query.rootSessionId ||
    result.instance.subagentId !== query.subagentId
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Subagent stop receipt scope mismatch",
    );
  return result;
}

export async function subagentConversationReadForClient(
  input: Access & { readonly query: UiSubagentConversationQuery },
): Promise<UiSubagentConversationView> {
  const { query, backend } = input;
  validateConversationQuery(query);
  const binding = capture(input, query);
  if (binding.rootSessionId !== query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Conversation reads require the selected root session",
    );
  await validateRoot(backend, query.rootSessionId);
  recheck(input, binding);
  if (!backend.getSubagentConversationView)
    throw Object.assign(new Error("Subagent conversations are unavailable"), {
      code: "SESSION_RECOVERY_UNSUPPORTED",
    });
  const result = await backend.getSubagentConversationView(query);
  recheck(input, binding);
  if (
    result.rootSessionId !== query.rootSessionId ||
    result.subagentId !== query.subagentId ||
    result.view.version.runtimeEpoch !== input.epoch ||
    result.view.session.id !== result.view.version.sessionId ||
    result.executions.some(
      (execution) =>
        execution.rootSessionId !== query.rootSessionId ||
        execution.subagentId !== query.subagentId,
    )
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Conversation scope mismatch",
    );
  await validateRoot(backend, query.rootSessionId);
  recheck(input, binding);
  return {
    ...result,
    view: { ...result.view, bindingGeneration: binding.bindingGeneration },
  };
}

export async function watchSubagentConversationForClient(
  input: Access & {
    readonly query: UiSubagentConversationQuery;
    readonly signal?: AbortSignal;
  },
): Promise<UiSubagentConversationSelection> {
  validateConversationQuery(input.query);
  const initialBinding = capture(input, input.query);
  if (initialBinding.rootSessionId !== input.query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Conversation watch requires the selected root session",
    );
  const watchId = input.query.watchId ?? randomUUID();
  const admission = input.views.beginSubagentWatchAdmission(
    input.clientId,
    input.query.subagentId,
    watchId,
    input.query.watchSequence,
  );
  const onAbort = (): void => {
    admission.invalidate();
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  let retained = false;
  try {
    admission.assertCurrent();
    // Resolve the logical child through the same authorized source as reads.
    await subagentConversationReadForClient(input);
    admission.assertCurrent();
    const binding = capture(input, input.query);
    await input.backend.retainSubagentConversation?.({
      ...input.query,
      watchId,
    });
    retained = true;
    admission.assertCurrent();
    recheck(input, binding);
    const selection = input.views.watchSubagentConversation(
      input.clientId,
      binding,
      input.epoch,
      input.query.subagentId,
      watchId,
    );
    admission.complete();
    return selection;
  } catch (error) {
    admission.invalidate();
    if (retained)
      await input.backend.releaseSubagentConversation?.({
        ...input.query,
        watchId,
      });
    throw error;
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }
}

export function unwatchSubagentConversationForClient(
  input: Access & { readonly query: UiSubagentConversationUnwatchQuery },
): void {
  validateConversationQuery(input.query);
  if (typeof input.query.watchId !== "string" || !input.query.watchId)
    throw Object.assign(new Error("Invalid subagent watch"), {
      code: "INVALID_SESSION_QUERY",
    });
  const binding = capture(input, input.query);
  if (binding.rootSessionId !== input.query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Conversation watch requires the selected root session",
    );
  input.views.unwatchSubagentConversation(
    input.clientId,
    input.query.watchId,
    input.query.subagentId,
  );
}

export async function shellJobForClient(
  input: Access & {
    readonly method:
      | "listShellJobs"
      | "getShellJobOutput"
      | "readShellJobLog"
      | "stopShellJob"
      | "abandonShellJob";
    readonly query: import("ohbaby-sdk").UiShellJobQuery;
  },
): Promise<unknown> {
  const { query, method } = input;
  parseSessionQuery({ ...query, sessionId: query.rootSessionId });
  // SAFETY: only widens the query to read its unvalidated wire fields.
  const values = query as unknown as Record<string, unknown>;
  const integer = (value: unknown, min: number, max: number): boolean =>
    value === undefined ||
    (typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max);
  if (
    (method !== "listShellJobs" &&
      (typeof values.jobId !== "string" ||
        !values.jobId.trim() ||
        values.jobId.length > 256)) ||
    (method === "listShellJobs" && !integer(values.limit, 1, 100)) ||
    (method === "readShellJobLog" &&
      (!integer(values.offset, 0, Number.MAX_SAFE_INTEGER) ||
        !integer(values.maxBytes, 1, 65536))) ||
    (method === "abandonShellJob" && values.confirm !== true)
  )
    throw Object.assign(new Error("Invalid shell task query"), {
      code: "SHELL_JOB_INVALID_QUERY",
    });
  const binding = capture(input, query);
  if (binding.rootSessionId !== query.rootSessionId)
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Task access requires the selected root session",
    );
  await validateRoot(input.backend, query.rootSessionId);
  recheck(input, binding);
  query.signal?.throwIfAborted();
  const operation = input.backend[method] as
    | ((
        value: typeof query,
        beforeAccept?: () => void,
      ) => Promise<import("ohbaby-sdk").UiShellJobVersion>)
    | undefined;
  if (!operation)
    throw Object.assign(new Error("Shell tasks are unavailable"), {
      code: "SESSION_RECOVERY_UNSUPPORTED",
    });
  const run = (): ReturnType<typeof operation> =>
    operation.call(input.backend, query, () => {
      recheck(input, binding);
      query.signal?.throwIfAborted();
    });
  const result = await (method === "stopShellJob" ||
  method === "abandonShellJob"
    ? input.views.ownership.operate(input.clientId, query.rootSessionId, run)
    : run());
  recheck(input, binding);
  await validateRoot(input.backend, query.rootSessionId);
  recheck(input, binding);
  query.signal?.throwIfAborted();
  if (
    result.rootSessionId !== query.rootSessionId ||
    result.runtimeEpoch !== input.epoch ||
    !Number.isSafeInteger(result.revision) ||
    result.revision < 1
  )
    throw permissionError(
      "SESSION_SCOPE_CHANGED",
      "Task snapshot scope or version mismatch",
    );
  return { ...result, bindingGeneration: binding.bindingGeneration };
}
