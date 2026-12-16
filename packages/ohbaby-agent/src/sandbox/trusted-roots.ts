import { TOOL_RESULTS_DIR } from "../paths/session-storage.js";
import path from "node:path";
import { pathKey, localPathQueries } from "../utils/path-canonicalize.js";
import type { PathQueries } from "../utils/path-canonicalize.js";
import { containsOrEqualPath } from "./boundary.js";

export type TrustedRootKind =
  | "active-skill"
  | "external-read-approved"
  | "session-storage"
  | "session-scratch"
  | "external-approved"
  | "external-write-approved"
  | "skill-output"
  | "workspace";

export interface TrustedRoot {
  readonly kind: TrustedRootKind;
  readonly path: string;
  readonly source?: string;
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

  /** Hold this turn's verified storage paths separately from the context's remembered approvals. */
  async withInitialRoots(
    initial: readonly TrustedRoot[],
    files: Pick<PathQueries, "targetPath">,
  ): Promise<TrustedRootRegistry> {
    const lease = new TrustedRootRegistry(this.files, this);
    for (const root of initial) await lease.add(root, files);
    return lease;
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
    const roots = this.snapshot();
    const systemPath = isSessionSystemPath(roots, absolutePath);
    return roots.some(
      (root) =>
        root.kind !== "session-storage" &&
        (!systemPath ||
          root.kind === "external-read-approved" ||
          root.kind === "external-write-approved") &&
        containsOrEqualPath(root.path, absolutePath, this.files.paths),
    );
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

/** Shell directory access needs its own approval; file reads/writes do not grant it. */
export function isShellTrustedRootKind(kind: TrustedRootKind): boolean {
  return (
    kind !== "session-storage" &&
    kind !== "external-read-approved" &&
    kind !== "external-write-approved"
  );
}

/** Registered storage takes precedence over an ordinary workspace or skill root. */
export function isSessionSystemPath(
  roots: readonly TrustedRoot[],
  target: string,
): boolean {
  return roots.some(
    (storage) =>
      storage.kind === "session-storage" &&
      containsOrEqualPath(storage.path, target) &&
      !roots.some(
        (scratch) =>
          scratch.kind === "session-scratch" &&
          containsOrEqualPath(storage.path, scratch.path) &&
          containsOrEqualPath(scratch.path, target),
      ),
  );
}
