import { remoteWorkspaceSummary } from "../../services/session/remote-binding.js";
import { isUserFacingSession } from "../../services/session/types.js";
import type { UiSession, UiSnapshot } from "ohbaby-sdk";
import type {
  Session as CoreSession,
  SessionManager,
} from "../../services/session/index.js";
import { matchesInitialWorkspaces } from "../../services/session/workspace-selection.js";
import { normalizeSessionReasoning } from "../../services/session/session-reasoning.js";

export type InProcessSessionManager = Pick<
  SessionManager,
  | "create"
  | "get"
  | "listChildren"
  | "listByProject"
  | "listByWorkingDirectory"
  | "update"
> &
  Partial<
    Pick<
      SessionManager,
      | "findReusableEmptyPrimary"
      | "incrementStats"
      | "recordWorkingDirectory"
      | "readSettings"
      | "rename"
    >
  >;

export interface ResolveSessionForNewPromptInput {
  readonly createSession: (id?: string) => Promise<UiSession>;
  readonly explicitSessionId?: string;
  readonly getUiSession: (id: string) => Promise<UiSession | null | undefined>;
  /** Checks persisted message, run, and prompt facts before reuse. */
  readonly isAuthoritativelyEmpty?: (id: string) => Promise<boolean>;
  readonly projectRoot: string;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly reuseInactiveEmptySessions?: boolean;
  readonly sessionManager?: InProcessSessionManager;
  readonly snapshot: UiSnapshot;
}

export interface ResolvedSessionForNewPrompt {
  readonly coreSession?: CoreSession;
  readonly isNewSession: boolean;
  readonly session: UiSession;
}

export function sessionMetadataToUiSession(session: CoreSession): UiSession {
  return {
    createdAt: new Date(session.createdAt).toISOString(),
    id: session.id,
    messages: [],
    ...(session.sideChat ? { isSideChat: true } : {}),
    executionMode: session.executionMode ?? "auto",
    permissionLevel: session.permissionLevel ?? "default",
    reasoning: normalizeSessionReasoning(session.reasoning),
    modelEntryId: session.modelEntryId,
    workingDirectory: session.workingDirectory,
    workspaceDirectory: session.workspaceDirectory ?? null,
    ...(session.remoteWorkspace && {
      remoteWorkspace: remoteWorkspaceSummary(session.remoteWorkspace),
    }),
    additionalWorkspaceDirectories: session.additionalWorkspaceDirectories,
    title: session.title,
    updatedAt: new Date(session.updatedAt).toISOString(),
  };
}

export function isPrimarySession(session: CoreSession): boolean {
  return !session.isSubagent;
}

export function sortCoreSessionsByUpdatedAtDesc(
  left: CoreSession,
  right: CoreSession,
): number {
  if (right.updatedAt !== left.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }
  return right.createdAt - left.createdAt;
}

export function sortUiSessionsByUpdatedAtDesc(
  left: UiSession,
  right: UiSession,
): number {
  const leftUpdatedAt = parseUiTimestamp(left.updatedAt) ?? 0;
  const rightUpdatedAt = parseUiTimestamp(right.updatedAt) ?? 0;
  if (rightUpdatedAt !== leftUpdatedAt) {
    return rightUpdatedAt - leftUpdatedAt;
  }
  return (
    (parseUiTimestamp(right.createdAt) ?? 0) -
    (parseUiTimestamp(left.createdAt) ?? 0)
  );
}

export function parseUiTimestamp(value: string): number | undefined {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

export function isReusableUiSession(
  session: UiSession,
  projectRoot: string,
  additional?: readonly string[],
): boolean {
  return (
    !session.isSideChat &&
    session.executionMode !== "plan" &&
    (session.permissionLevel ?? "default") === "default" &&
    session.messages.length === 0 &&
    matchesInitialWorkspaces(session, projectRoot, additional)
  );
}

function isReusableCoreSession(
  session: CoreSession | null | undefined,
  projectRoot: string,
  additional?: readonly string[],
): session is CoreSession {
  return (
    session !== null &&
    session !== undefined &&
    isUserFacingSession(session) &&
    session.status === "active" &&
    session.executionMode !== "plan" &&
    (session.permissionLevel ?? "default") === "default" &&
    session.stats.messageCount === 0 &&
    matchesInitialWorkspaces(session, projectRoot, additional)
  );
}

function snapshotSession(
  snapshot: UiSnapshot,
  sessionId: string,
): UiSession | undefined {
  return snapshot.sessions.find((session) => session.id === sessionId);
}

async function resolveUiSession(
  input: ResolveSessionForNewPromptInput,
  sessionId: string,
): Promise<UiSession | null> {
  const session = snapshotSession(input.snapshot, sessionId);
  if (session) {
    return session;
  }
  return (await input.getUiSession(sessionId)) ?? null;
}

function withCoreProjectRoot(
  session: UiSession,
  coreSession: CoreSession | null | undefined,
): UiSession {
  if (session.workingDirectory || !coreSession) {
    return session;
  }
  return {
    ...session,
    workingDirectory: coreSession.workingDirectory,
  };
}

async function resolveReusableUiSession(input: {
  readonly projectRoot: string;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly session: UiSession | null | undefined;
  readonly sessionManager?: InProcessSessionManager;
  readonly isAuthoritativelyEmpty?: (id: string) => Promise<boolean>;
}): Promise<ResolvedSessionForNewPrompt | null> {
  if (
    !input.session ||
    !isReusableUiSession(
      input.session,
      input.projectRoot,
      input.additionalWorkspaceDirectories,
    )
  ) {
    return null;
  }
  if (
    input.isAuthoritativelyEmpty &&
    !(await input.isAuthoritativelyEmpty(input.session.id))
  )
    return null;
  if (!input.sessionManager) {
    return {
      isNewSession: false,
      session: input.session,
    };
  }

  const coreSession = await input.sessionManager.get(input.session.id);
  if (
    !isReusableCoreSession(
      coreSession,
      input.projectRoot,
      input.additionalWorkspaceDirectories,
    )
  ) {
    return null;
  }
  return {
    coreSession,
    isNewSession: false,
    session: withCoreProjectRoot(input.session, coreSession),
  };
}

export async function resolveSessionForNewPrompt(
  input: ResolveSessionForNewPromptInput,
): Promise<ResolvedSessionForNewPrompt> {
  if (input.explicitSessionId) {
    const [uiSession, coreSession] = await Promise.all([
      resolveUiSession(input, input.explicitSessionId),
      input.sessionManager?.get(input.explicitSessionId),
    ]);
    if (uiSession) {
      return {
        ...(coreSession ? { coreSession } : {}),
        isNewSession: false,
        session: withCoreProjectRoot(uiSession, coreSession),
      };
    }
    if (coreSession) {
      return {
        coreSession,
        isNewSession: false,
        session: sessionMetadataToUiSession(coreSession),
      };
    }
    return {
      isNewSession: true,
      session: await input.createSession(input.explicitSessionId),
    };
  }

  if (input.reuseInactiveEmptySessions === false) {
    return {
      isNewSession: true,
      session: await input.createSession(),
    };
  }

  if (input.snapshot.activeSessionId) {
    const activeSession = await resolveUiSession(
      input,
      input.snapshot.activeSessionId,
    );
    const resolved = await resolveReusableUiSession({
      projectRoot: input.projectRoot,
      additionalWorkspaceDirectories: input.additionalWorkspaceDirectories,
      session: activeSession,
      sessionManager: input.sessionManager,
      isAuthoritativelyEmpty: input.isAuthoritativelyEmpty,
    });
    if (resolved) {
      return resolved;
    }
  }

  if (input.reuseInactiveEmptySessions !== true) {
    return {
      isNewSession: true,
      session: await input.createSession(),
    };
  }

  async function resolveCoreCandidate(
    candidate: CoreSession | null | undefined,
  ): Promise<ResolvedSessionForNewPrompt | null> {
    if (
      !isReusableCoreSession(
        candidate,
        input.projectRoot,
        input.additionalWorkspaceDirectories,
      )
    )
      return null;
    if (
      input.isAuthoritativelyEmpty &&
      !(await input.isAuthoritativelyEmpty(candidate.id))
    )
      return null;
    const uiSession = await resolveUiSession(input, candidate.id);
    if (
      uiSession &&
      !isReusableUiSession(
        uiSession,
        input.projectRoot,
        input.additionalWorkspaceDirectories,
      )
    )
      return null;
    return {
      coreSession: candidate,
      isNewSession: false,
      session: uiSession
        ? withCoreProjectRoot(uiSession, candidate)
        : sessionMetadataToUiSession(candidate),
    };
  }

  const firstCoreCandidate =
    await input.sessionManager?.findReusableEmptyPrimary?.(
      input.projectRoot,
      input.additionalWorkspaceDirectories,
    );
  const firstResolved = await resolveCoreCandidate(firstCoreCandidate);
  if (firstResolved) return firstResolved;

  if (input.sessionManager) {
    const coreCandidates = await input.sessionManager.listByWorkingDirectory(
      input.projectRoot,
      { status: "active" },
    );
    for (const candidate of [...coreCandidates].sort(
      sortCoreSessionsByUpdatedAtDesc,
    )) {
      if (candidate.id === firstCoreCandidate?.id) continue;
      const resolved = await resolveCoreCandidate(candidate);
      if (resolved) return resolved;
    }
  }

  for (const candidate of input.snapshot.sessions) {
    const resolved = await resolveReusableUiSession({
      projectRoot: input.projectRoot,
      additionalWorkspaceDirectories: input.additionalWorkspaceDirectories,
      session: candidate,
      sessionManager: input.sessionManager,
      isAuthoritativelyEmpty: input.isAuthoritativelyEmpty,
    });
    if (resolved) {
      return resolved;
    }
  }

  return {
    isNewSession: true,
    session: await input.createSession(),
  };
}
