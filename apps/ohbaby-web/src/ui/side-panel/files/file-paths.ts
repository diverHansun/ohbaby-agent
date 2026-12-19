import type { PreviewRoot } from "../../../api/daemon/session-files.js";

/**
 * One cache key per root, selected workspace folder and protocol path. The
 * folder is the actual directory, so two folders' same-named files never
 * share an entry; it is ignored outside `workspace`.
 */
export function refKey(
  root: PreviewRoot,
  path: string,
  workspace?: string,
): string {
  return `${root}\u0000${root === "workspace" ? (workspace ?? "") : ""}\u0000${path}`;
}

/** The parts of a `refKey`. */
export function splitRefKey(key: string): {
  readonly root: PreviewRoot;
  readonly workspace?: string;
  readonly path: string;
} {
  const [root = "", workspace = "", ...rest] = key.split("\u0000");
  return {
    root: root as PreviewRoot,
    ...(workspace === "" ? {} : { workspace }),
    path: rest.join("\u0000"),
  };
}

/** The selected folders of a scope: the primary first, then the others. */
export function selectedFolders(scope: {
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories?: readonly string[];
}): readonly string[] {
  return scope.workspaceDirectory === null
    ? []
    : [
        scope.workspaceDirectory,
        ...(scope.additionalWorkspaceDirectories ?? []).filter(
          (directory) => directory !== scope.workspaceDirectory,
        ),
      ];
}

/** The protocol parent of a POSIX path; a root entry's parent is `""`, never `"."`. */
export function parentDir(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** The last segment of a protocol path. */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Every ancestor directory of `path`, outermost first, without `""`. */
export function ancestorDirs(path: string): string[] {
  const parts = path.split("/");
  return parts
    .slice(0, -1)
    .map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** The folder name of an absolute directory, Windows or POSIX (06 §6.2). */
export function folderName(directory: string): string {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  const name = trimmed.slice(
    Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1,
  );
  return name.length > 0 ? name : directory;
}

/**
 * The absolute path of `path` under a listing's `rootPath`, with the root's
 * own separator (06 §5: never the scope's `workspaceDirectory`).
 */
export function absolutePath(rootPath: string, path: string): string {
  if (path === "") return rootPath;
  const windows = !rootPath.includes("/") && rootPath.includes("\\");
  const separator = windows ? "\\" : "/";
  const base = rootPath.endsWith(separator) ? rootPath : rootPath + separator;
  return base + (windows ? path.replaceAll("/", "\\") : path);
}

/**
 * Where a relative Markdown link in `fromDir` points, as a protocol path, or
 * undefined for anything that is not a file inside the same root: links with
 * a scheme, absolute paths, in-page anchors, folders and `..` past the root.
 */
export function resolveLink(fromDir: string, href: string): string | undefined {
  const target = relativeLink(href);
  if (!target) return undefined;
  const parts = joinRelative(fromDir === "" ? [] : fromDir.split("/"), target);
  return parts?.length ? parts.join("/") : undefined;
}

/** Resolves a local Markdown link against the document's absolute directory. */
export function resolveAbsoluteLink(
  fromDir: string,
  href: string,
  relativeDir?: string,
): string | undefined {
  const target = relativeLink(href);
  if (!target) return undefined;
  // A rooted document uses this fallback only when the link leaves its root.
  if (
    relativeDir !== undefined &&
    joinRelative(relativeDir === "" ? [] : relativeDir.split("/"), target)
  )
    return undefined;
  const prefix = /^(?:[a-z]:[\\/]|\/)/iu.exec(fromDir)?.[0];
  if (!prefix || fromDir.startsWith("//")) return undefined;
  const separator = prefix.at(-1) ?? "/";
  const parts = joinRelative(
    fromDir.slice(prefix.length).split(/[\\/]/u).filter(Boolean),
    target,
  );
  return parts?.length ? prefix + parts.join(separator) : undefined;
}

function relativeLink(href: string): string | undefined {
  const target = href.split(/[?#]/u, 1)[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(target).replaceAll("\\", "/");
  } catch {
    return undefined;
  }
  if (
    decoded === "" ||
    decoded.startsWith("/") ||
    decoded.endsWith("/") ||
    /^[a-z][a-z0-9+.-]*:/iu.test(decoded)
  ) {
    return undefined;
  }
  return decoded;
}

function joinRelative(parts: string[], target: string): string[] | undefined {
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts;
}
