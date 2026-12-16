import {
  pathKey,
  pathFor,
  type TargetPaths,
} from "../utils/path-canonicalize.js";
import type { SandboxPathBoundary } from "./types.js";
export function containsOrEqualPath(
  parent: string,
  child: string,
  rules?: TargetPaths,
): boolean {
  const p = pathFor(rules);
  const a = pathKey(parent, rules),
    b = pathKey(child, rules);
  return a === b || b.startsWith(a.endsWith(p.sep) ? a : a + p.sep);
}
export function classifySandboxPath(input: {
  readonly paths?: TargetPaths;
  readonly absolutePath: string;
  readonly trustedRoots?: readonly string[];
  readonly workdir?: string;
}): SandboxPathBoundary {
  return containsTrustedPath(input) ? "inside" : "outside";
}

export function containsTrustedPath(input: {
  readonly paths?: TargetPaths;
  readonly absolutePath: string;
  readonly trustedRoots?: readonly string[];
  readonly workdir?: string;
}): boolean {
  const roots = input.trustedRoots ?? (input.workdir ? [input.workdir] : []);
  return roots.some((root) =>
    containsOrEqualPath(root, input.absolutePath, input.paths),
  );
}
