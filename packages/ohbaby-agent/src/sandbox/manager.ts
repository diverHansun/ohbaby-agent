import { verifyWorkdir } from "../execution/workdir.js";
import {
  localPathQueries,
  type PathQueries,
} from "../utils/path-canonicalize.js";

import {
  SandboxContextAlreadyExistsError,
  SandboxContextNotFoundError,
} from "./errors.js";
import {
  freezeCapabilities,
  type InternalSandboxContext,
  snapshotContext,
} from "./context.js";
import { createSessionBoundary } from "./session-boundary.js";
import { normalizeSandboxScope, type NormalizedSandboxScope } from "./scope.js";
import { TrustedRootRegistry } from "./trusted-roots.js";
import type {
  CreateContextOptions,
  SandboxAcquireTarget,
  SandboxContext,
  SessionBoundary,
  SandboxManagerOptions,
  SandboxScopeInput,
} from "./types.js";

function randomId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

/** Session directory bindings only. Execution lifetimes belong to the selected backend. */
export class SandboxManager {
  private readonly contexts = new Map<string, InternalSandboxContext>();
  private readonly pending = new Map<string, NormalizedSandboxScope>();
  private readonly now: () => number;
  private readonly createContextId: () => string;

  private disposed = false;

  constructor(private readonly options: SandboxManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.createContextId =
      options.createContextId ?? ((): string => randomId("sandbox_context"));
  }

  async createContext(
    input: SandboxScopeInput,
    options: CreateContextOptions,
  ): Promise<SandboxContext> {
    if (this.disposed) {
      throw new Error("Sandbox manager is disposed");
    }
    const scope = normalizeSandboxScope(input);
    if (this.contexts.has(scope.scopeKey) || this.pending.has(scope.scopeKey)) {
      throw new SandboxContextAlreadyExistsError(scope.scopeKey);
    }

    this.pending.set(scope.scopeKey, scope);
    try {
      const files = options.files ?? localPathQueries;
      const workdir = await verifyWorkdir(options.workdir, files);
      const capabilities = freezeCapabilities({
        isolation: "none",
        readOnly: false,
        canExecCommands: true,
        supportsGit: true,
      });
      const trustedRoots = TrustedRootRegistry.create(workdir, files);
      const context: InternalSandboxContext = {
        fsId: files.id,
        capabilities,
        contextId: this.createContextId(),
        contextScopeId: scope.contextScopeId,
        createdAt: this.now(),

        scopeKey: scope.scopeKey,
        sessionId: scope.sessionId,
        status: "active",
        trustedRoots,

        workdir,
      };
      if (this.pending.get(scope.scopeKey) !== scope)
        throw new SandboxContextNotFoundError(scope.scopeKey);
      this.contexts.set(scope.scopeKey, context);

      return snapshotContext(context);
    } finally {
      if (this.pending.get(scope.scopeKey) === scope)
        this.pending.delete(scope.scopeKey);
    }
  }
  async ensureContext(
    input: SandboxScopeInput,
    options: CreateContextOptions,
  ): Promise<SandboxContext> {
    const scope = normalizeSandboxScope(input);
    const existing = this.contexts.get(scope.scopeKey);
    if (existing?.status === "active") {
      const files = options.files ?? localPathQueries;
      if (
        existing.fsId !== files.id ||
        existing.workdir !== (await verifyWorkdir(options.workdir, files))
      )
        throw new Error("Sandbox target changed");
      return snapshotContext(existing);
    }

    return this.createContext(scope, options);
  }

  private activeContext(scopeKey: string): InternalSandboxContext {
    if (this.disposed) throw new Error("Sandbox manager is disposed");
    const context = this.contexts.get(scopeKey);
    if (context?.status !== "active")
      throw new SandboxContextNotFoundError(scopeKey);
    return context;
  }

  async prepare(
    input: SandboxAcquireTarget,
    files: PathQueries = localPathQueries,
  ): Promise<SessionBoundary> {
    const scope = normalizeSandboxScope(input);
    const context = this.activeContext(scope.scopeKey);
    if (context.fsId !== files.id) throw new Error("Filesystem changed");

    let trustedRoots = context.trustedRoots;
    if (files.id === "local" && this.options.initialTrustedRoots) {
      try {
        const initial = await this.options.initialTrustedRoots(scope);
        trustedRoots = await trustedRoots.withInitialRoots(initial, files);
      } catch (error) {
        try {
          this.options.onInitialTrustedRootsError?.(error, scope);
        } catch {
          /* A diagnostic failure must not change boundary checks. */
        }
      }
      // Storage verification yields. Only admit this turn to the original live context.
      if (this.activeContext(scope.scopeKey) !== context)
        throw new SandboxContextNotFoundError(scope.scopeKey);
    }
    return createSessionBoundary({
      context,
      files,
      trustedRoots,
      assertCurrent: () => {
        if (this.activeContext(scope.scopeKey) !== context)
          throw new Error("Execution environment changed");
      },
    });
  }
  getContext(input: SandboxScopeInput): SandboxContext | undefined {
    const scope = normalizeSandboxScope(input);
    const context = this.contexts.get(scope.scopeKey);
    return context ? snapshotContext(context) : undefined;
  }

  destroyContext(input: SandboxScopeInput): Promise<void> {
    return new Promise<void>((resolve) => {
      const { scopeKey } = normalizeSandboxScope(input);
      this.pending.delete(scopeKey);
      this.contexts.delete(scopeKey);
      resolve();
    });
  }
  async destroySessionContexts(sessionId: string): Promise<void> {
    for (const scope of [...this.pending.values(), ...this.contexts.values()])
      if (scope.sessionId === sessionId) await this.destroyContext(scope);
  }
  dispose(): Promise<void> {
    this.disposed = true;
    this.pending.clear();
    this.contexts.clear();
    return Promise.resolve();
  }
}
