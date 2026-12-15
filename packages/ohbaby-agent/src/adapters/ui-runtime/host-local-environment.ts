import {
  resolveToolPath,
  type PathQueries,
} from "../../utils/path-canonicalize.js";
import { realpathSync } from "node:fs";
import {
  localCommandContext,
  localExecution,
  localFiles,
  type ToolExecutionEnvironment,
} from "../../execution/index.js";
import path from "node:path";
import {
  AdapterRegistry,
  HostLocalAdapter,
  SandboxManager,
  normalizeSandboxScope,
  type SandboxAcquireTarget,
  type SandboxLease,
  type SandboxManagerPort,
  type SandboxScopeInput,
  type SandboxManagerOptions,
} from "../../sandbox/index.js";

export interface HostLocalSandboxManager extends SandboxManagerPort {
  destroySessionContexts(sessionId: string): Promise<void>;
  destroyContext(input: SandboxScopeInput): Promise<void>;
  dispose(): Promise<void>;
  setSessionWorkdir(sessionId: string, workdir: string): Promise<void>;
}

function normalizeForBoundary(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  const root = path.parse(resolved).root;
  const withoutTrailingSeparator =
    resolved.length > root.length ? resolved.replace(/[\\/]+$/u, "") : resolved;
  return process.platform === "win32"
    ? withoutTrailingSeparator.toLowerCase()
    : withoutTrailingSeparator;
}

function isOutsideRelativePath(relativePath: string): boolean {
  return (
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativePath)
  );
}

function assertInsideWorkdir(
  workdir: string,
  inputPath: string,
  resolved: string,
): string {
  const normalizedRoot = normalizeForBoundary(workdir);
  const normalizedCandidate = normalizeForBoundary(resolved);
  if (normalizedRoot === normalizedCandidate) {
    return resolved;
  }
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  if (isOutsideRelativePath(relative)) {
    throw new Error(`Path escapes workspace: ${inputPath}`);
  }
  return resolved;
}

function realpathExistingDirectory(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch (nativeError) {
    if (isNotFound(nativeError)) {
      return path.resolve(directory);
    }
    try {
      return realpathSync(directory);
    } catch (error) {
      if (isNotFound(error)) {
        return path.resolve(directory);
      }
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

export function createHostLocalEnvironment(
  workdir = process.cwd(),
): ToolExecutionEnvironment {
  const root = realpathExistingDirectory(path.resolve(workdir));

  return {
    ...localExecution,
    workdir: root,
    resolvePath(inputPath: string): string {
      return assertInsideWorkdir(
        root,
        inputPath,
        resolveToolPath(root, inputPath),
      );
    },
    async resolvePathForExisting(inputPath: string): Promise<string> {
      const resolved = await localFiles.realpath(
        resolveToolPath(root, inputPath),
      );
      return assertInsideWorkdir(root, inputPath, resolved);
    },
    async resolvePathForWrite(inputPath: string): Promise<string> {
      const target = resolveToolPath(root, inputPath);
      const resolved = await localFiles.targetPath(target);
      return assertInsideWorkdir(root, inputPath, resolved);
    },
    resolveCommandContext: () => localCommandContext(root),
  };
}

export function createHostLocalSandboxManager(
  workdir?: string,
  options: Pick<
    SandboxManagerOptions,
    "initialTrustedRoots" | "onInitialTrustedRootsError"
  > = {},
): HostLocalSandboxManager {
  let fallbackWorkdir =
    workdir === undefined ? undefined : path.resolve(workdir);
  const registry = new AdapterRegistry();
  registry.register(new HostLocalAdapter());
  const manager = new SandboxManager({ adapterRegistry: registry, ...options });
  const operations = new Map<string, Promise<void>>();
  const sessionWorkdirs = new Map<string, string>();

  function withOperation(
    key: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const previous = operations.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    const tracked = current.finally(() => {
      if (operations.get(key) === tracked) {
        operations.delete(key);
      }
    });
    operations.set(key, tracked);
    return tracked;
  }

  async function waitForSessionOperation(sessionId: string): Promise<void> {
    const pending = operations.get(sessionId);
    if (pending) {
      await pending;
    }
  }

  async function ensureScopedWorkdir(
    input: SandboxScopeInput,
    nextWorkdir: string,
    files: PathQueries = localFiles,
  ): Promise<void> {
    const scope = normalizeSandboxScope(input);
    const resolvedWorkdir = await files.targetPath(nextWorkdir);
    const existing = manager.getContext(scope);
    if (existing && path.resolve(existing.workdir) !== resolvedWorkdir) {
      if (existing.leaseCount > 0) {
        throw new Error(
          `Cannot change active sandbox workdir for scope: ${scope.scopeKey}`,
        );
      }
      await manager.destroyContext(scope);
    }
    await manager.ensureContext(scope, {
      files,
      adapterId: "host-local",
      workdir: resolvedWorkdir,
    });
  }

  function workdirForAcquire(input: SandboxAcquireTarget): string {
    if (typeof input !== "string" && input.workdir !== undefined) {
      return input.workdir;
    }
    const scope = normalizeSandboxScope(input);
    return (
      sessionWorkdirs.get(scope.sessionId) ??
      (fallbackWorkdir ??= process.cwd())
    );
  }

  return {
    async destroySessionContexts(sessionId): Promise<void> {
      sessionWorkdirs.delete(sessionId);
      await manager.destroySessionContexts(sessionId);
    },

    destroyContext(input): Promise<void> {
      const scope = normalizeSandboxScope(input);
      return withOperation(scope.scopeKey, async () => {
        await manager.destroyContext(scope);
      });
    },

    setSessionWorkdir(sessionId, workdir): Promise<void> {
      return withOperation(sessionId, async () => {
        const environment = createHostLocalEnvironment(workdir);
        sessionWorkdirs.set(sessionId, environment.workdir);
        await ensureScopedWorkdir({ sessionId }, environment.workdir);
      });
    },

    async acquire(
      input: SandboxAcquireTarget,
      files: PathQueries = localFiles,
    ): Promise<SandboxLease> {
      const scope = normalizeSandboxScope(input);
      await waitForSessionOperation(scope.sessionId);
      await withOperation(scope.scopeKey, async () => {
        await ensureScopedWorkdir(scope, workdirForAcquire(input), files);
      });
      return await manager.acquire(scope, files);
    },

    release(lease: SandboxLease): Promise<void> {
      return manager.release(lease);
    },

    async dispose(): Promise<void> {
      await Promise.allSettled([...operations.values()]);
      sessionWorkdirs.clear();
      await manager.dispose();
    },
  };
}
