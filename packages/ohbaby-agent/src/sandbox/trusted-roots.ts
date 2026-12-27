import { TOOL_RESULTS_DIR } from "../paths/session-storage.js";
import path from "node:path";
import { pathKey, localPathQueries } from "../utils/path-canonicalize.js";
import type { PathQueries, TargetPaths } from "../utils/path-canonicalize.js";
import { containsOrEqualPath } from "./boundary.js";

export type TrustedRootKind =
  | "active-skill"
  | "sessions"
  | "session-storage"
  | "session-scratch"
  | "skill-output"
  | "workspace";

export interface TrustedRoot {
  readonly kind: TrustedRootKind;
  readonly path: string;
  readonly source?: string;
}

export function containsTrustedPath(
  roots: readonly TrustedRoot[],
  absolutePath: string,
  paths: PathQueries["paths"],
): boolean {
  return (
    !isSessionSystemPath(roots, absolutePath) &&
    roots.some(
      (root) =>
        isShellTrustedRootKind(root.kind) &&
        containsOrEqualPath(root.path, absolutePath, paths),
    )
  );
}

export class TrustedRootRegistry {
  private readonly roots = new Map<string, TrustedRoot>();

  private constructor(
    private readonly files: PathQueries,
    private readonly parent?: TrustedRootRegistry,
  ) {}

  static create(
    canonicalWorkdir: string,
    files: PathQueries = localPathQueries,
  ): TrustedRootRegistry {
    const roots = new TrustedRootRegistry(files);
    roots.addCanonicalRoot({ kind: "workspace", path: canonicalWorkdir });
    return roots;
  }

  /** Hold this turn's verified storage paths separately from the runtime skill roots. */
  async withInitialRoots(
    initial: readonly TrustedRoot[],
    files: Pick<PathQueries, "targetPath">,
  ): Promise<TrustedRootRegistry> {
    const turn = new TrustedRootRegistry(this.files, this);
    for (const root of initial) await turn.add(root, files);
    return turn;
  }

  async add(
    input: {
      readonly kind: TrustedRootKind;
      readonly path: string;
      readonly source?: string;
    },
    files: Pick<PathQueries, "targetPath">,
  ): Promise<TrustedRoot> {
    return this.addCanonicalRoot({
      ...input,
      path: await files.targetPath(input.path),
    });
  }

  contains(absolutePath: string): boolean {
    return containsTrustedPath(this.snapshot(), absolutePath, this.files.paths);
  }

  snapshot(): readonly TrustedRoot[] {
    return [...(this.parent?.snapshot() ?? []), ...this.roots.values()];
  }

  private addCanonicalRoot(root: TrustedRoot): TrustedRoot {
    const resolved = {
      ...root,
      path: root.path,
    };
    this.roots.set(
      resolved.kind + ":" + pathKey(root.path, this.files.paths),
      resolved,
    );
    return resolved;
  }
}

export function resolveSessionToolResultsDir(
  roots: readonly TrustedRoot[],
): string | undefined {
  const storage = roots.find((root) => root.kind === "session-storage");
  return storage && path.join(storage.path, TOOL_RESULTS_DIR);
}

export function isInsideSessionToolResults(
  roots: readonly TrustedRoot[],
  target: string,
): boolean {
  const dir = resolveSessionToolResultsDir(roots);
  return dir !== undefined && containsOrEqualPath(dir, target);
}

export function isShellTrustedRootKind(kind: TrustedRootKind): boolean {
  return kind !== "session-storage" && kind !== "sessions";
}
/** Registered storage takes precedence over an ordinary workspace or skill root. */
export function isSessionSystemPath(
  roots: readonly TrustedRoot[],
  target: string,
  paths?: TargetPaths,
): boolean {
  return roots.some(
    (storage) =>
      (storage.kind === "sessions" || storage.kind === "session-storage") &&
      containsOrEqualPath(storage.path, target, paths) &&
      !roots.some(
        (scratch) =>
          scratch.kind === "session-scratch" &&
          containsOrEqualPath(storage.path, scratch.path, paths) &&
          containsOrEqualPath(scratch.path, target, paths),
      ),
  );
}
