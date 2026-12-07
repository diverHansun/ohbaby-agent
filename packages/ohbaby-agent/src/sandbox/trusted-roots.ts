import { TOOL_RESULTS_DIR } from "../paths/session-storage.js";
import path from "node:path";
import { canonicalizePathTarget } from "../utils/path-canonicalize.js";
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

function rootKey(rootPath: string, kind: TrustedRootKind): string {
  const normalized = path.normalize(path.resolve(rootPath));
  return `${kind}:${process.platform === "win32" ? normalized.toLowerCase() : normalized}`;
}

export class TrustedRootRegistry {
  private readonly roots = new Map<string, TrustedRoot>();

  private constructor(private readonly parent?: TrustedRootRegistry) {}

  static async create(workspaceRoot: string): Promise<TrustedRootRegistry> {
    const roots = new TrustedRootRegistry();
    await roots.add({ kind: "workspace", path: workspaceRoot });
    return roots;
  }

  /** Hold this turn's verified storage paths separately from the context's remembered approvals. */
  async withInitialRoots(
    initial: readonly TrustedRoot[],
  ): Promise<TrustedRootRegistry> {
    const lease = new TrustedRootRegistry(this);
    for (const root of initial) await lease.add(root);
    return lease;
  }

  async add(input: {
    readonly kind: TrustedRootKind;
    readonly path: string;
    readonly source?: string;
  }): Promise<TrustedRoot> {
    const trustedRoot = this.addCanonicalRoot({
      ...input,
      path: await canonicalizePathTarget(input.path),
    });
    return trustedRoot;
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
        containsOrEqualPath(root.path, absolutePath),
    );
  }

  snapshot(): readonly TrustedRoot[] {
    return [...(this.parent?.snapshot() ?? []), ...this.roots.values()];
  }

  private addCanonicalRoot(root: TrustedRoot): TrustedRoot {
    const resolved = {
      ...root,
      path: path.resolve(root.path),
    };
    this.roots.set(rootKey(resolved.path, resolved.kind), resolved);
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
