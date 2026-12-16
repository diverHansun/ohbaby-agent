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
  SessionBoundary,
} from "./types.js";

export function createSessionBoundary(input: {
  readonly context: InternalSandboxContext;
  readonly files: PathQueries;
  readonly trustedRoots: TrustedRootRegistry;
  readonly assertCurrent: () => void;
}): SessionBoundary {
  const { context, trustedRoots, files } = input;
  function assertTrusted(inputPath: string, resolvedPath: string): string {
    if (!trustedRoots.contains(resolvedPath))
      throw new SandboxBoundaryError(inputPath, context.workdir, resolvedPath);
    return resolvedPath;
  }

  return {
    fsId: files.id,
    capabilities: context.capabilities,
    contextId: context.contextId,
    contextScopeId: context.contextScopeId,
    assertCurrent: input.assertCurrent,
    scopeKey: context.scopeKey,
    sessionId: context.sessionId,
    workdir: context.workdir,

    containsTrustedPath(absolutePath: string): boolean {
      return trustedRoots.contains(absolutePath);
    },

    resolvePath(inputPath: string): string {
      const resolvedPath = resolveToolPath(
        context.workdir,
        inputPath,
        files.paths,
      );
      return assertTrusted(inputPath, resolvedPath);
    },

    async resolvePathForExisting(inputPath: string): Promise<string> {
      const target = resolveToolPath(context.workdir, inputPath, files.paths);
      const resolvedPath = await files.realpath(target);
      return assertTrusted(inputPath, resolvedPath);
    },

    async resolvePathForWrite(inputPath: string): Promise<string> {
      const target = resolveToolPath(context.workdir, inputPath, files.paths);
      const resolvedPath = await files.targetPath(target);
      return assertTrusted(inputPath, resolvedPath);
    },

    resolveCommandContext(_options?: CommandContextOptions): CommandContext {
      return {
        cwd: context.workdir,
        kind: files.id === "local" ? "host-local" : files.id,
      };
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

    trustPath(input): ReturnType<SessionBoundary["trustPath"]> {
      return context.trustedRoots.add(input, files);
    },

    trustedRoots(): ReturnType<SessionBoundary["trustedRoots"]> {
      return trustedRoots.snapshot();
    },
  };
}
