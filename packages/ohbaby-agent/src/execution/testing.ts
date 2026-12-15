import { resolveToolPath } from "../utils/path-canonicalize.js";
import { localExecution } from "./local.js";
import type { ToolExecutionEnvironment } from "./types.js";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import type { ToolExecutionContext } from "../core/tool-scheduler/types.js";
import type { SandboxLease } from "../sandbox/types.js";
import { preflightSandboxCommand } from "../sandbox/preflight.js";

/** Test fixture with permissive path resolution. Use a real lease for boundary tests. */
export function createTestEnvironment(
  input: Pick<ToolExecutionEnvironment, "workdir"> &
    Partial<ToolExecutionEnvironment>,
): ToolExecutionEnvironment {
  const fs = input.fs ?? localExecution.fs;
  const resolve = (value: string): string =>
    resolveToolPath(input.workdir, value);
  return {
    ...localExecution,
    resolvePath: resolve,
    resolvePathForExisting: (value) => fs.realpath(resolve(value)),
    resolvePathForWrite: (value) => fs.targetPath(resolve(value)),
    resolveCommandContext: () => ({ cwd: input.workdir, kind: "host-local" }),
    ...input,
  };
}

export function createFileTestContext(
  workdir: string,
): ToolExecutionContext & { environment: ToolExecutionEnvironment } {
  return {
    callId: "call_1",
    messageId: "message_1",
    sessionId: "session_1",
    signal: new AbortController().signal,
    environment: createHostLocalEnvironment(workdir),
  };
}

export function createTestLease(workdir: string): SandboxLease {
  return {
    ...createTestEnvironment({ workdir }),
    retain: () => () => Promise.resolve(),
    adapterId: "host-local",
    capabilities: {
      isolation: "none",
      canExecCommands: true,
      supportsGit: false,
      readOnly: false,
    },
    sessionId: "session",
    scopeKey: "session",
    contextId: "context",
    leaseId: "lease",
    containsTrustedPath: () => true,
    trustedRoots: () => [{ kind: "workspace", path: workdir }],
    trustPath: (input) => Promise.resolve(input),
    preflight: (command, shellKind) =>
      preflightSandboxCommand({ command, shellKind, workdir }),
    release: () => Promise.resolve(),
  };
}
