import path from "node:path";
import {
  type PathQueries,
  resolveToolPath,
} from "../utils/path-canonicalize.js";
import { SandboxBoundaryError } from "./errors.js";
import type { InternalSandboxContext } from "./context.js";
import {
  isShellTrustedRootKind,
  type TrustedRootRegistry,
} from "./trusted-roots.js";
import { preflightSandboxCommand } from "./preflight.js";
import type {
  CommandContext,
  CommandContextOptions,
  PreflightResult,
  SandboxLease,
} from "./types.js";

export function createSandboxLease(input: {
  readonly context: InternalSandboxContext;
  readonly files: PathQueries;
  readonly trustedRoots: TrustedRootRegistry;
  readonly leaseId: string;
  readonly release: (leaseId: string) => Promise<void>;
  readonly retain?: () => () => Promise<void>;
}): SandboxLease {
  let released = false;
  let references = 1;
  const { context, trustedRoots, files } = input;
  function assertTrusted(inputPath: string, resolvedPath: string): string {
    if (!trustedRoots.contains(resolvedPath))
      throw new SandboxBoundaryError(inputPath, context.workdir, resolvedPath);
    return resolvedPath;
  }

  async function releaseReference(): Promise<void> {
    references -= 1;
    if (references === 0) await input.release(input.leaseId);
  }

  return {
    adapterId: context.adapterId,
    capabilities: context.capabilities,
    contextId: context.contextId,
    contextScopeId: context.contextScopeId,
    leaseId: input.leaseId,
    scopeKey: context.scopeKey,
    sessionId: context.sessionId,
    workdir: context.workdir,

    containsTrustedPath(absolutePath: string): boolean {
      return trustedRoots.contains(path.resolve(absolutePath));
    },

    resolvePath(inputPath: string): string {
      const resolvedPath = resolveToolPath(context.workdir, inputPath);
      return assertTrusted(inputPath, resolvedPath);
    },

    async resolvePathForExisting(inputPath: string): Promise<string> {
      const target = resolveToolPath(context.workdir, inputPath);
      const resolvedPath = await files.realpath(target);
      return assertTrusted(inputPath, resolvedPath);
    },

    async resolvePathForWrite(inputPath: string): Promise<string> {
      const target = resolveToolPath(context.workdir, inputPath);
      const resolvedPath = await files.targetPath(target);
      return assertTrusted(inputPath, resolvedPath);
    },

    resolveCommandContext(options?: CommandContextOptions): CommandContext {
      return (
        context.adapter.resolveCommandContext?.(context.handle, options) ?? {
          cwd: context.workdir,
          kind: context.adapterId,
        }
      );
    },

    preflight(command, shellKind): Promise<PreflightResult> {
      return preflightSandboxCommand({
        files,
        command,
        shellKind,
        sessionRoots: trustedRoots.snapshot(),
        trustedRoots: trustedRoots
          .snapshot()
          .filter((root) => isShellTrustedRootKind(root.kind))
          .map((root) => root.path),
        workdir: context.workdir,
      });
    },

    trustPath(input): ReturnType<SandboxLease["trustPath"]> {
      return context.trustedRoots.add(input, files);
    },

    trustedRoots(): ReturnType<SandboxLease["trustedRoots"]> {
      return trustedRoots.snapshot();
    },

    retain(): () => Promise<void> {
      if (released) throw new Error("Cannot retain a released sandbox lease");
      const releaseRetention = input.retain?.();
      references += 1;
      let referenceReleased = false;
      return async (): Promise<void> => {
        if (referenceReleased) return;
        referenceReleased = true;
        try {
          await releaseReference();
        } finally {
          await releaseRetention?.();
        }
      };
    },

    async release(): Promise<void> {
      if (released) {
        return;
      }
      released = true;
      await releaseReference();
    },
  };
}
