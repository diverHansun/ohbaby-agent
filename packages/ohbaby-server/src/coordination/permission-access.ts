import { isUiInitialPermission } from "ohbaby-sdk";
import type {
  UiBackendClient,
  UiPermissionBinding,
  UiPermissionSnapshot,
  UiSessionIndexEntry,
} from "ohbaby-sdk";
import {
  DaemonForbiddenError,
  type DaemonClientViewCoordinator,
  parseDaemonStartupIntent,
} from "./client-view.js";

export function permissionError(
  code: string,
  message: string,
): Error & { code: string } {
  return Object.assign(new DaemonForbiddenError(message), { code });
}

export function parsePermissionBinding(value: unknown): UiPermissionBinding {
  if (!value || typeof value !== "object")
    throw permissionError(
      "PERMISSION_SCOPE_CHANGED",
      "Permission binding is required",
    );
  const input = value as Record<string, unknown>;
  if (
    typeof input.permissionEpoch !== "string" ||
    !input.permissionEpoch ||
    !(
      input.rootSessionId === null ||
      (typeof input.rootSessionId === "string" &&
        input.rootSessionId.length > 0)
    ) ||
    !Number.isSafeInteger(input.bindingGeneration) ||
    (input.bindingGeneration as number) < 1
  )
    throw permissionError(
      "PERMISSION_SCOPE_CHANGED",
      "Invalid permission binding",
    );
  return {
    permissionEpoch: input.permissionEpoch,
    rootSessionId: input.rootSessionId,
    bindingGeneration: input.bindingGeneration as number,
  };
}

interface ClientStartup {
  readonly key: string;
  pending?: Promise<UiPermissionBinding>;
}

const clientStartups = new WeakMap<
  DaemonClientViewCoordinator,
  Map<string, ClientStartup>
>();

export async function initializePermissionClient(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  intent: unknown,
  epoch: string,
): Promise<UiPermissionBinding> {
  const parsedIntent = parseDaemonStartupIntent(intent);
  const key = JSON.stringify([
    epoch,
    parsedIntent.autoReview,
    parsedIntent.startupSessionMode?.type,
    parsedIntent.resumeSessionId,
    parsedIntent.initialPermission?.mode,
    parsedIntent.initialPermission?.level,
  ]);
  const startups =
    clientStartups.get(views) ?? new Map<string, ClientStartup>();
  clientStartups.set(views, startups);
  const previous = startups.get(clientId);
  if (previous?.key === key) {
    if (previous.pending) return previous.pending;
    if (views.isRegistered(clientId)) return views.binding(clientId, epoch);
  }
  const startup: ClientStartup = { key };
  startups.set(clientId, startup);
  try {
    startup.pending = registerPermissionClient(
      backend,
      views,
      clientId,
      parsedIntent,
      epoch,
    );
    return await startup.pending;
  } catch (error) {
    if (startups.get(clientId) === startup) startups.delete(clientId);
    throw error;
  } finally {
    delete startup.pending;
  }
}

async function registerPermissionClient(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  parsedIntent: ReturnType<typeof parseDaemonStartupIntent>,
  epoch: string,
): Promise<UiPermissionBinding> {
  const attempt = views.beginRegistration(clientId);
  const previous = views.isRegistered(clientId)
    ? views.binding(clientId, epoch)
    : undefined;
  const sessions = await backend.getSessionIndex();
  views.assertRegistration(clientId, attempt);
  if (previous) views.assertBinding(clientId, previous, epoch);
  views.initializeClient(clientId, { sessions }, parsedIntent);
  let binding = views.binding(clientId, epoch);
  // Opening a session that runs elsewhere is only viewing it: its settings stay.
  if (
    binding.rootSessionId &&
    parsedIntent.initialPermission &&
    !views.ownership.isOccupiedFor(clientId, binding.rootSessionId)
  ) {
    await backend.setPermission({
      sessionId: binding.rootSessionId,
      ...parsedIntent.initialPermission,
    });
    // The write succeeded for its original target; a later selection wins the view.
    views.assertRegistration(clientId, attempt);
    binding = views.binding(clientId, epoch);
  }
  if (binding.rootSessionId)
    void backend
      .initializeSession?.(binding.rootSessionId)
      .catch(() => undefined);
  return binding;
}

export async function validateRoot(
  backend: UiBackendClient,
  rootSessionId: string | null,
): Promise<UiSessionIndexEntry | undefined> {
  if (rootSessionId === null) return;
  const index = await backend.getSessionIndex();
  const session = index.find((item) => item.id === rootSessionId);
  if (!session || session.parentId || session.isSubagent)
    throw permissionError(
      "PERMISSION_SCOPE_CHANGED",
      "Selected session is not an available root session",
    );
  return session;
}

export async function selectPermissionSession(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  rootSessionId: string,
  epoch: string,
  expectedGeneration?: number,
): Promise<UiPermissionBinding> {
  const finishOperation = views.beginSessionOperation(clientId, rootSessionId);
  try {
    const previous = views.binding(clientId, epoch);
    if (
      expectedGeneration !== undefined &&
      previous.bindingGeneration !== expectedGeneration
    )
      throw permissionError(
        "PERMISSION_SCOPE_CHANGED",
        "Session selection has changed",
      );
    const selected = await validateRoot(backend, rootSessionId);
    views.assertLevelSupported(clientId, selected?.permissionLevel);
    views.assertBinding(clientId, previous, epoch);
    views.selectSession(clientId, rootSessionId, previous.bindingGeneration);
    const binding = views.binding(clientId, epoch);
    if (binding.rootSessionId)
      void backend
        .initializeSession?.(binding.rootSessionId)
        .catch(() => undefined);
    return binding;
  } finally {
    finishOperation();
  }
}

export async function setPermissionForClient(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  update: Parameters<UiBackendClient["setPermission"]>[0] | null | undefined,
  binding: UiPermissionBinding,
  epoch: string,
): ReturnType<UiBackendClient["setPermission"]> {
  if (!update?.sessionId || update.sessionId !== binding.rootSessionId)
    throw permissionError(
      "PERMISSION_SCOPE_CHANGED",
      "Permission update requires the bound session",
    );
  const { sessionId } = update;
  views.assertBinding(clientId, binding, epoch);
  return views.ownership.operate(clientId, sessionId, async () => {
    const current = await validateRoot(backend, sessionId);
    views.assertLevelSupported(clientId, current?.permissionLevel);
    views.assertLevelSupported(clientId, update.level);
    views.assertBinding(clientId, binding, epoch);
    const setting = { mode: update.mode, level: update.level };
    if (!isUiInitialPermission(setting))
      throw new Error("Select an execution mode or permission level");
    return backend.setPermission({ ...setting, sessionId });
  });
}

export async function permissionSnapshotForClient(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  expected: UiPermissionBinding,
  epoch: string,
): Promise<UiPermissionSnapshot> {
  views.assertBinding(clientId, expected, epoch);
  await validateRoot(backend, expected.rootSessionId);
  views.assertBinding(clientId, expected, epoch);
  const snapshot = await backend.getPermissionSnapshot(expected);
  views.assertBinding(clientId, expected, epoch);
  if (
    snapshot.permissionEpoch !== epoch ||
    snapshot.rootSessionId !== expected.rootSessionId
  )
    throw permissionError(
      "PERMISSION_SCOPE_CHANGED",
      "Permission runtime has changed",
    );
  return { ...snapshot, bindingGeneration: expected.bindingGeneration };
}

export async function respondPermissionForClient(
  backend: UiBackendClient,
  views: DaemonClientViewCoordinator,
  clientId: string,
  id: string,
  response: Parameters<UiBackendClient["respondPermission"]>[1],
  expected: UiPermissionBinding,
  epoch: string,
): Promise<void> {
  views.assertBinding(clientId, expected, epoch);
  const respond = async (): Promise<void> => {
    await validateRoot(backend, expected.rootSessionId);
    views.assertBinding(clientId, expected, epoch);
    await backend.respondPermission(id, response, expected);
  };
  return expected.rootSessionId === null
    ? respond()
    : views.ownership.operate(clientId, expected.rootSessionId, respond);
}
