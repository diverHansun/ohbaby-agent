export {
  DuplicateSessionError,
  ForkTargetInvalidError,
  HistoryCutInvalidError,
  SessionMovedError,
  SessionNotFoundError,
} from "./errors.js";
export { SessionEvent } from "./events.js";
export { createSessionIdGenerator } from "./id-generator.js";
export {
  createInMemorySessionManager,
  createSessionManager,
} from "./manager.js";
export {
  clearDefaultDirectoryWorkspaceBindings,
  createDatabaseSessionStore,
  listKnownSessionWorkingDirectories,
  readSessionRow,
  writeSessionWorkspaceBinding,
  type SessionWorkspaceBinding,
} from "./database-store.js";
export {
  DefaultDirectoryNotWorkspaceError,
  normalizeWorkspaceSelection,
  type SessionWorkspaceUpdate,
} from "./workspace-selection.js";
export {
  applySessionWorkspaceMove,
  SessionWorkspaceMoveError,
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
  type SessionWorkspaceMoveErrorCode,
  type SessionWorkspaceMovePlan,
} from "./workspace-move.js";
export {
  GLOBAL_SESSION_PAGE_DEFAULT_LIMIT,
  GLOBAL_SESSION_PAGE_MAX_LIMIT,
  InvalidGlobalSessionCursorError,
  getGlobalSession,
  listGlobalSessions,
  markSessionSeen,
  searchGlobalSessions,
  splitSearchKeywords,
  type GlobalSession,
  type GlobalSessionPage,
  type GlobalSessionPageInput,
  type SessionSearchHit,
  type SessionSearchPage,
} from "./global-query.js";
export { createInMemorySessionStore } from "./store.js";
export {
  createTemporarySessionTitle,
  sessionTitleIntent,
  isDefaultSessionTitle,
  sanitizePromptForSessionTitle,
} from "./prompt-sanitizer.js";
export {
  createFallbackSessionTitleFromMessages,
  resolveSessionDisplayTitle,
} from "./title-fallback.js";
export {
  cleanGeneratedSessionTitle,
  generateSessionTitle,
} from "./title-generator.js";
export {
  assertSessionInWorkspace,
  isSessionInWorkingDirectory,
  isSessionDirectoryCaseInsensitivePlatform,
  normalizeSessionDirectory,
  resolveSessionWorkspaceBinding,
  sameSessionDirectory,
  sessionTargetWorkingDirectory,
  withSessionWorkingDirectory,
} from "./working-directory.js";
export type { GenerateSessionTitleInput } from "./title-generator.js";
export type { SessionDirectoryCompareOptions } from "./working-directory.js";
export { isSideChatSession } from "./types.js";
export type {
  CreateSessionOptions,
  ListSessionOptions,
  MessageCleaner,
  ProjectInfo,
  ProjectResolver,
  RemoveSessionOptions,
  Session,
  SessionManager,
  SessionManagerOptions,
  SessionStore,
  SessionStats,
  SessionStatsDelta,
  SessionStatus,
  UpdateSessionPatch,
} from "./types.js";
export type { SanitizePromptOptions } from "./prompt-sanitizer.js";

export {
  restoreArchivedSession,
  deleteArchivedSession,
  SessionArchiveError,
  type SessionArchiveErrorCode,
  type RestoreArchivedSessionInput,
  type DeletedSessionData,
} from "./archive.js";
export { cleanupDeletedSessionFiles } from "./archive-files.js";
export {
  commitRemoteWorkspace,
  createRemoteWorkspace,
  listRemoteGroups,
  readRemoteWorkspace,
  remoteFsId,
  remoteWorkspaceGroup,
  remoteWorkspaceSummary,
  type RemoteDirectory,
  type RemoteSessionWorkspace,
  type RemoteWorkspaceChange,
  type VerifiedSshTarget,
} from "./remote-workspace.js";
