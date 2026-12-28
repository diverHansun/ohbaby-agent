import fs from "node:fs";
import path from "node:path";

function normalizeForComparison(value: string): string {
  const normalized = normalizePath(value);
  const withoutTrailingSeparator =
    normalized.length > path.parse(normalized).root.length
      ? normalized.replace(/[\\/]+$/u, "")
      : normalized;

  return process.platform === "win32"
    ? withoutTrailingSeparator.toLowerCase()
    : withoutTrailingSeparator;
}

export function normalizePath(value: string): string {
  const resolved = path.resolve(value);
  let current = resolved;

  for (;;) {
    try {
      const realCurrent = fs.realpathSync.native(current);
      const suffix = path.relative(current, resolved);
      return suffix === "" ? realCurrent : path.join(realCurrent, suffix);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.normalize(resolved);
      }
      current = parent;
    }
  }
}

export function containsOrEqual(parent: string, child: string): boolean {
  const normalizedParent = normalizeForComparison(parent);
  const normalizedChild = normalizeForComparison(child);
  if (normalizedParent === normalizedChild) {
    return true;
  }
  const relative = path.relative(normalizedParent, normalizedChild);

  return (
    relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  );
}

export function contains(parent: string, child: string): boolean {
  return (
    normalizeForComparison(parent) !== normalizeForComparison(child) &&
    containsOrEqual(parent, child)
  );
}

/**
 * The macOS and Windows apps read this code from runtime.asar. The system cannot
 * start or open a file inside an archive, so use the real copy packed beside it.
 */
export function unpackedPath(file: string): string {
  if (
    !("resourcesPath" in process) ||
    typeof process.resourcesPath !== "string"
  )
    return file;
  // Module resolution can canonicalize the drive or a directory symlink.
  const archive = path.join(
    fs.realpathSync.native(process.resourcesPath),
    "runtime.asar",
  );
  const relative = path.relative(archive, file);
  return relative.startsWith("node_modules" + path.sep)
    ? path.join(archive + ".unpacked", relative)
    : file;
}

export function overlaps(first: string, second: string): boolean {
  return containsOrEqual(first, second) || containsOrEqual(second, first);
}
