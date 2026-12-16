import type {
  SandboxCapabilities,
  SandboxContext,
  SandboxContextStatus,
} from "./types.js";
import type { TrustedRootRegistry } from "./trusted-roots.js";

export interface InternalSandboxContext {
  readonly contextId: string;
  readonly contextScopeId?: string;
  readonly scopeKey: string;
  readonly sessionId: string;
  readonly fsId: string;
  readonly trustedRoots: TrustedRootRegistry;
  readonly workdir: string;
  readonly capabilities: SandboxCapabilities;
  readonly createdAt: number;
  readonly waiters: (() => void)[];
  leaseCount: number;
  status: SandboxContextStatus;
}

export function freezeCapabilities(
  capabilities: SandboxCapabilities,
): SandboxCapabilities {
  return Object.freeze({ ...capabilities });
}

export function snapshotContext(
  context: InternalSandboxContext,
): SandboxContext {
  return {
    fsId: context.fsId,
    capabilities: context.capabilities,
    contextId: context.contextId,
    contextScopeId: context.contextScopeId,
    createdAt: context.createdAt,
    leaseCount: context.leaseCount,
    scopeKey: context.scopeKey,
    sessionId: context.sessionId,
    status: context.status,
    workdir: context.workdir,
  };
}
