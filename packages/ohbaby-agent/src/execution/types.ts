import type { FileVersion } from "../tools/utils/file-versions.js";
import type {
  FileOpenOptions,
  readWriteTarget,
  writeTextFileAtomic,
} from "../tools/utils/text-files.js";
import type {
  searchWithRipgrep,
  SearchCompletion,
} from "../tools/utils/ripgrep-search.js";
import type {
  listFilesWithRipgrep,
  GlobProcessCompletion,
} from "../tools/utils/ripgrep-files.js";
import type { ProcessIdentity } from "../shell/process-identity.js";
import type {
  KillTreeResult as StopResult,
  ProcessTreeState,
} from "../shell/process.js";

import type {
  CommandContext as ToolCommandContext,
  CommandContextOptions as ToolCommandContextOptions,
  PreflightResult,
  TrustedRoot,
  TrustedRootKind,
} from "../sandbox/index.js";

export type { ToolCommandContext, ToolCommandContextOptions };

/** Path resolution must preserve Node error codes, including ENOENT, EEXIST, ENOTDIR and ELOOP. */
export interface ExecutionBoundary {
  readonly scopeKey?: string;
  assertCurrent?(): void;
  readonly workdir: string;
  containsTrustedPath?(absolutePath: string, original?: string): boolean;
  expectedReadIdentity?(resolvedPath: string): { dev: number; ino: number };
  resolvePath(inputPath: string): string;
  /** fresh asks the filesystem again even if this call already knows the target. */
  resolvePathForExisting(
    inputPath: string,
    options?: { readonly fresh?: boolean },
  ): Promise<string>;
  resolvePathForWrite(inputPath: string): Promise<string>;
  resolveCommandContext(
    options?: ToolCommandContextOptions,
  ): ToolCommandContext;
  preflight?(
    command: string,
    shellKind: PreflightResult["shellKind"],
  ): Promise<PreflightResult>;
  trustPath?(input: {
    readonly kind: TrustedRootKind;
    readonly path: string;
    readonly source?: string;
  }): Promise<TrustedRoot>;
  trustedRoots?(): readonly TrustedRoot[];
}

export type {
  FileVersion,
  SearchCompletion,
  GlobProcessCompletion,
  StopResult,
  ProcessTreeState,
  ProcessIdentity,
};
export type {
  RipgrepMatch,
  SearchStopReason,
} from "../tools/utils/ripgrep-search.js";

export interface ReadTarget {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly identity: { readonly dev: string; readonly ino: string };
  readonly external: boolean;
  /** The request named this exact target, so its path and kind are already known. */
  readonly settled?: boolean;
}

/** The single target given to a remote file mutation. A parent is required
 * only when the original one-root protocol cannot reach that target. */
export interface FileWriteScope {
  sent: boolean;
  readonly targetRevoked?: AbortSignal;
  readonly path: string;
  readonly version?: FileVersion;
  readonly missingParents: readonly string[];
  parent?: { path: string; identity: ReadTarget["identity"] };
  readonly assertCurrent: () => void;
}

export interface ToolExecutionEnvironment extends ExecutionBoundary {
  bindWrite?(scope: FileWriteScope): WorkspaceFiles;
  watchWrite?(path: string): void;
  readonly approvedRead?: ReadTarget;
  bindRead?(target: ReadTarget): Pick<ExecutionCapabilities, "fs" | "search">;
  readonly targets?: ExecutionTargets;
  readonly workspace?: string;
  /** Human-readable approval text only. Grants remain bound to the filesystem ID. */
  readonly deviceLabel?: string;
  readonly workspaceGrant?: string;
  readonly approvedWrite?: {
    readonly progress: RemoteWriteProgress;
    readonly scope: FileWriteScope;
    readonly check: () => Promise<void>;
  };
  readonly disconnected?: AbortSignal;
  readonly outputRoot?: string;
  /** Only direct Shell references may initialize the owning session’s remote scratch. */
  prepareShellScratch?(paths: readonly string[]): Promise<void>;
  readonly commandEnv?: Readonly<Record<string, string | undefined>>;
  readonly platform?: string;
  retain?(): () => void | Promise<void>;
  workspaces?(
    purpose?: "write",
  ): readonly { fsId: string; path: string; grant?: string }[];
  /** Identity only. Does not grant additional filesystem access. */
  directoryGrants?(when?: "before-acquire"): readonly {
    path: string;
    grant: string;
    revoked?: AbortSignal;
  }[];
  readonly searchScope?: import("../sandbox/search.js").SearchScope;
  readonly fs: WorkspaceFiles;
  readonly search: WorkspaceSearch;
  readonly process: WorkspaceProcess;
}

export type ExecutionCapabilities = Pick<
  ToolExecutionEnvironment,
  | "fs"
  | "search"
  | "process"
  | "retain"
  | "workspaces"
  | "bindRead"
  | "bindWrite"
>;

export interface FileType {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}
export interface FileInfo extends FileType {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly version: FileVersion;
}
/** The path resolved. An ENOENT error here means nothing exists at it. */
export type PathStat = { readonly path: string } & (
  | { readonly info: FileInfo; readonly error?: undefined }
  | { readonly info?: undefined; readonly error: Error }
);
export interface DirectoryEntry extends FileType {
  readonly name: string;
}

export interface PageRequest {
  readonly filePath: string;
  readonly expectedDeviceInode?: FileOpenOptions["expectedDeviceInode"];
  readonly offset: number;
  readonly limit: number;
  readonly cursor?: string;
  readonly signal: AbortSignal;
}
export interface FilePage {
  readonly output: string;
  readonly metadata: Record<string, unknown>;
  /** Absent when this page did not observe content. */
  readonly version?: FileVersion;
}
export interface BoundedRead extends FileOpenOptions {
  readonly filePath: string;
  readonly limit: number;
  readonly label: string;
  readonly signal?: AbortSignal;
  readonly expected?: FileVersion;
}
export interface TargetRead extends FileOpenOptions {
  readonly filePath: string;
  readonly previewBudget: number;
  readonly signal?: AbortSignal;
}
export type WriteTarget = Awaited<ReturnType<typeof readWriteTarget>>;
/** Per invocation only. The journal exists before any bytes leave the host. */
export interface RemoteWriteProgress {
  id?: string;
  metadataWarning?: string;
  parents?: "creating" | "created";
  createdCount?: number;
  stagingCleanupUnconfirmed?: boolean;
  status?: "submitted" | "committed" | "rejected";
}
export interface AtomicWrite {
  /** For approved local writes the caller owns parent creation and publication checks. */
  readonly beforePublish?: () => Promise<void>;
  readonly progress?: RemoteWriteProgress;
  readonly filePath: string;
  readonly content: string | Uint8Array;
  /** undefined requests exclusive creation. */
  readonly previous: FileVersion | undefined;
  readonly signal?: AbortSignal;
  readonly mode?: number;
}
export type WriteResult = Awaited<ReturnType<typeof writeTextFileAtomic>>;

/** Non-local implementations must preserve the same Node error codes as ExecutionBoundary. */
export interface WorkspaceFiles {
  /** Directory listing and search verify the approved root when opening it. */
  readonly verifiesSearchIdentity?: boolean;
  sensitiveLocations?(): import("../sandbox/denylist.js").SensitiveLocations;
  readonly id: string;
  readonly paths: import("../utils/path-canonicalize.js").TargetPaths;
  realpath(path: string): Promise<string>;
  targetPath(path: string): Promise<string>;
  targetPaths?: import("../utils/path-canonicalize.js").PathQueries["targetPaths"];
  /** Lock identity only. Never open a file by this key. */
  resourcePath(path: string): Promise<string>;
  stat(path: string, options?: { noFollow?: boolean }): Promise<FileInfo>;
  /** Optional round-trip saving. Answers realpath and then stat, or targetPath
   * and then stat with noFollow. Rejects only if the path does not resolve. */
  pathStat?(path: string, mode: "realpath" | "targetPath"): Promise<PathStat>;
  mkdir(
    path: string,
    options?: {
      recursive?: boolean;
      signal?: AbortSignal;
      progress?: RemoteWriteProgress;
    },
  ): Promise<void>;
  readdir(
    path: string,
    limit?: number,
  ): Promise<DirectoryEntry[] & { readonly skipped?: number }>;
  digest?(
    path: string,
    expected: FileVersion,
    signal: AbortSignal,
  ): Promise<string>;
  readPage(input: PageRequest): Promise<FilePage>;
  readSnapshot?(
    input: PageRequest,
    identity: ReadTarget["identity"],
  ): Promise<FilePage>;
  readBounded(input: BoundedRead): Promise<Uint8Array>;
  readWriteTarget(input: TargetRead): Promise<WriteTarget>;
  writeAtomic(input: AtomicWrite): Promise<WriteResult>;
}

export type GrepRequest = Omit<
  Parameters<typeof searchWithRipgrep>[0],
  "executablePath" | "targets" | "grepCandidates" | "inputFd"
>;
export type GlobRequest = Omit<
  Parameters<typeof listFilesWithRipgrep>[0],
  "executablePath" | "targets" | "grepCandidates"
>;
export interface WorkspaceSearch {
  readonly supportsFilter?: boolean;
  grep(input: GrepRequest): Promise<SearchCompletion>;
  glob(input: GlobRequest): Promise<GlobProcessCompletion>;
}

export interface PreparedCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}
export interface LocalProcessIdentity {
  readonly pid: number;
  readonly pgid: number | null;
  readIdentity(): Promise<ProcessIdentity>;
}
export interface ProcessCleanup {
  readonly delivery?: "not-sent" | "rejected" | "disconnected";
  /** The original request is still draining after the close deadline. */
  readonly pending?: true;
  readonly cleanup: StopResult["status"];
  readonly terminatedChildren?: boolean;
}
export interface ProcessCloseInfo extends ProcessCleanup {
  readonly outputComplete: boolean;
  readonly outcomeUnknown: boolean;
}
export interface ProcessEvents {
  stdout(chunk: Uint8Array): void;
  stderr(chunk: Uint8Array): void;
  error(error: Error, source: "spawn" | "stdin" | "stdout" | "stderr"): void;
  exit(code: number | null, signal: string | null): void;
  close(
    code: number | null,
    signal: string | null,
    info?: ProcessCloseInfo,
  ): void;
  /** A remote cleanup receipt arrived after the local close deadline. */
  cleanup?(info: ProcessCleanup): void;
}
export interface ProcessHandle {
  readonly local?: LocalProcessIdentity;
  /** The remote output pipes can close before the final cleanup receipt. */
  readonly outputComplete?: boolean;
  observe(events: ProcessEvents): void;
  /** Request output shutdown. The observer must still receive close eventually. */
  closeOutput(): void;
  /** Settle within a bounded time, reporting unconfirmed if the tree may still be alive. */
  stop(): Promise<StopResult>;
  probeTree(): ProcessTreeState;
}
export interface WorkspaceProcess {
  /** Undefined for a host-selected shell, null when the target has no shell. */
  readonly shellPath?: string | null;
  readonly executable?: (path: string) => Promise<boolean>;
  readonly searchPath?: () => Promise<string | undefined>;
  readonly readGit?: import("../sandbox/git.js").GitReader;
  /** Only a consumed Shell approval may supply a one-call external starting directory. */
  spawn(
    input: PreparedCommand,
    approval?: { readonly externalCwd?: string; check(): void },
  ): ProcessHandle;
}

/** Issued by the host for a verified device and account. One lease per call. */
export interface ExecutionLease {
  readonly client: import("./remote/client.js").ExecClient;
  readonly revoked: AbortSignal;
  check(): void;
  retain(): () => void | Promise<void>;
  release(): void | Promise<void>;
}

export interface ExecutionTarget {
  readonly sessionOwnerId?: string;
  readonly deviceLabel?: string;
  /** Root-session disconnect is stronger than removing just this directory. */
  readonly disconnected?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly id: string;
  readonly fsId: string;
  readonly root: string;
  /** Unique to this grant, even if the same directory is added again. */
  readonly revoked: AbortSignal;
  acquire?(
    signal: AbortSignal,
    checkAccess: () => void,
  ): Promise<ExecutionLease>;
}

export interface ExecutionTargets {
  /** SSH-only turns cannot fall back to the host, even with an empty directory list. */
  readonly ssh?: () => {
    readonly disconnected: boolean;
    readonly platform?: string;
    readonly scratch?: string;
    readonly shellPath?: string | null;
  };
  /** Pinned at turn start. Omission keeps the existing host environment. */
  readonly defaultId?: string;
  list(): readonly ExecutionTarget[];
}
