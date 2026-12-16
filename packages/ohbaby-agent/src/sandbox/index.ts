export {
  SandboxBoundaryError,
  SandboxContextAlreadyExistsError,
  SandboxContextNotFoundError,
} from "./errors.js";
export { SandboxManager } from "./manager.js";
export { normalizeSandboxScope, sandboxScopeKey } from "./scope.js";
export {
  classifySandboxPath,
  containsOrEqualPath,
  containsTrustedPath,
} from "./boundary.js";
export { classifyDenylistedPath, classifySensitivePath } from "./denylist.js";
export { resolveSandboxPathArg } from "./paths.js";
export {
  preflightSandboxCommand,
  preflightSandboxShellAnalysis,
} from "./preflight.js";
export type {
  CommandContext,
  CommandContextOptions,
  CreateContextOptions,
  DenylistReason,
  PreflightCommand,
  PreflightDenylistHit,
  PreflightExternalPath,
  PreflightInternalPath,
  PreflightResult,
  PreflightSensitivePath,
  SandboxAcquireInput,
  SandboxAcquireTarget,
  SandboxCapabilities,
  SandboxContext,
  SandboxContextStatus,
  SandboxIsolation,
  SandboxLease,
  SandboxManagerPort,
  SandboxManagerOptions,
  SandboxPathBoundary,
  SandboxPreflightInput,
  SandboxShellAnalysisPreflightInput,
  SandboxScopeIdentity,
  SandboxScopeInput,
  TrustPathInput,
} from "./types.js";
export type { NormalizedSandboxScope } from "./scope.js";
export type { TrustedRoot, TrustedRootKind } from "./trusted-roots.js";
