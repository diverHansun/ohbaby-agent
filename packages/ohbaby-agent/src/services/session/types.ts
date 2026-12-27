import type { Level, Mode } from "../../permission/types.js";
import { processOwnerId } from "../../utils/process-owner.js";
import type { ReasoningConfig } from "ohbaby-llm";
import type { BusInstance } from "../../bus/index.js";
import type { RemoteSessionWorkspace } from "./remote-binding.js";

export type SessionStatus = "active" | "archived";

export interface SessionStats {
  readonly messageCount: number;
  readonly lastMessageAt?: number;
}

export interface SideChatMetadata {
  readonly mainSessionId: string;
  readonly boundaryMessageId: string;
  /** Older records only stored a PID. */
  readonly ownerId?: string;
  readonly ownerPid: number;
}

export function isSideChatSession(session: Pick<Session, "sideChat">): boolean {
  return session.sideChat !== undefined;
}

/** Other live processes own their temporary conversations and permission state. */
export function isLocalPrimarySession(session: Session): boolean {
  return (
    !session.isSubagent &&
    (!session.sideChat || session.sideChat.ownerId === processOwnerId)
  );
}

export function isUserFacingSession(session: Session): boolean {
  return !session.isSubagent && !isSideChatSession(session);
}

export interface SessionSettings {
  readonly executionMode?: Mode;
  readonly permissionLevel?: Level;
}

export function effectiveSessionSettings(session: SessionSettings): {
  mode: Mode;
  level: Level;
} {
  return {
    mode: session.executionMode ?? "auto",
    level: session.permissionLevel ?? "default",
  };
}

export interface Session extends SessionSettings {
  readonly fork?: {
    readonly sourceSessionId: string;
    readonly sourceRunId: string;
  };
  readonly sideChat?: SideChatMetadata;
  readonly reasoning?: ReasoningConfig;
  readonly modelEntryId?: string;
  readonly id: string;
  readonly projectId: string;
  /** Execution directory used by the current or most recent turn. */
  readonly workingDirectory: string;
  /** Only SSH roots have this binding. Host routing stays in workingDirectory. */
  readonly remoteWorkspace?: RemoteSessionWorkspace;
  /** Identity of each live local directory binding, never an approval. */
  readonly workspaceGrantIds?: Readonly<Record<string, string>>;
  /** Sidebar workspace; absent means the session has no workspace. */
  readonly workspaceDirectory?: string;
  readonly additionalWorkspaceDirectories?: readonly string[];
  /** Execution directory for the next turn after a workspace change. */
  readonly pendingWorkingDirectory?: string;
  readonly title: string;
  readonly agentName: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly status: SessionStatus;
  readonly stats: SessionStats;
  readonly parentId?: string;
  readonly childrenIds: readonly string[];
  readonly isSubagent: boolean;
}

export interface ProjectInfo {
  readonly id: string;
  readonly rootPath: string;
}

export interface ProjectResolver {
  fromDirectory(directory: string): Promise<ProjectInfo> | ProjectInfo;
}

export interface MessageCleaner {
  removeMessages(sessionId: string): Promise<void>;
}

export interface CreateSessionOptions extends SessionSettings {
  readonly remoteWorkspace?: RemoteSessionWorkspace;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly id?: string;
  readonly title?: string;
  readonly agentName?: string;
  readonly parentId?: string;
}

export interface ListSessionOptions {
  readonly status?: SessionStatus;
  readonly limit?: number;
}

export interface UpdateSessionPatch extends SessionSettings {
  readonly reasoning?: ReasoningConfig;
  readonly modelEntryId?: string;
  readonly title?: string;
  readonly status?: SessionStatus;
  readonly agentName?: string;
}

export interface SessionWorkingDirectoryInput {
  readonly projectId: string;
  readonly workingDirectory: string;
  readonly updatedAt: number;
}

export interface SessionStatsDelta {
  readonly messageCountDelta?: number;
  /** Null explicitly clears the timestamp when history is empty. */
  readonly lastMessageAt?: number | null;
}

export interface RemoveSessionOptions {
  readonly cascadeChildren?: boolean;
}

export interface EnsureRootSessionInput extends SessionSettings {
  readonly remoteWorkspace?: RemoteSessionWorkspace;
  readonly additionalWorkspaceDirectories?: readonly string[];
  readonly id: string;
  readonly agentName: string;
  readonly workingDirectory: string;
  readonly title?: string;
}

export interface SessionManager {
  readSettings(sessionId: string): ReturnType<typeof effectiveSessionSettings>;
  ensureRoot(input: EnsureRootSessionInput): Promise<Session>;
  create(directory: string, options?: CreateSessionOptions): Promise<Session>;
  findReusableEmptyPrimary(
    directory: string,
    additional?: readonly string[],
  ): Promise<Session | null>;
  get(sessionId: string): Promise<Session | null>;
  listByProject(
    projectId: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  listByWorkingDirectory(
    workingDirectory: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  listChildren(
    parentId: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  getRecent(limit?: number): Promise<Session[]>;
  /** With expectedTitle, atomically updates only a matching active session; otherwise returns it unchanged. */
  update(
    sessionId: string,
    patch: UpdateSessionPatch,
    condition?: {
      readonly expectedTitle?: string;
      readonly expectedModelEntryId?: string;
    },
  ): Promise<Session>;
  /** Changes only the title; the session keeps its place in recency order. */
  rename(sessionId: string, title: string): Promise<Session>;
  incrementStats(sessionId: string, delta: SessionStatsDelta): Promise<Session>;
  /**
   * Records the directory a starting turn runs in. A pending change to that
   * directory is now applied; a newer pending target is kept.
   */
  recordWorkingDirectory(
    sessionId: string,
    workingDirectory: string,
  ): Promise<Session>;
  remove(sessionId: string, options?: RemoveSessionOptions): Promise<void>;
}

export interface SessionStore {
  readSettings(sessionId: string): ReturnType<typeof effectiveSessionSettings>;
  insert(session: Session): Promise<void>;
  get(sessionId: string): Promise<Session | null>;
  listByProject(
    projectId: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  listByWorkingDirectory(
    workingDirectory: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  listChildren(
    parentId: string,
    options?: ListSessionOptions,
  ): Promise<Session[]>;
  getRecent(limit: number): Promise<Session[]>;
  /** With expectedTitle, atomically updates only a matching active session; otherwise returns it unchanged. */
  update(
    sessionId: string,
    patch: Partial<Session>,
    condition?: {
      readonly expectedTitle?: string;
      readonly expectedModelEntryId?: string;
    },
  ): Promise<Session>;
  recordWorkingDirectory(
    sessionId: string,
    input: SessionWorkingDirectoryInput,
  ): Promise<Session>;
  remove(sessionId: string): Promise<void>;
  withTransaction<T>(
    operation: (store: SessionStore) => Promise<T>,
  ): Promise<T>;
}

export interface SessionManagerOptions {
  readonly bus: BusInstance;
  readonly store: SessionStore;
  readonly projectResolver: ProjectResolver;
  readonly messageCleaner: MessageCleaner;
  readonly createSessionId?: () => string;
  readonly now?: () => number;
}
