/** Display name of a workspace: the last path segment. */
export function workspaceLabel(directory: string): string {
  const segments = directory.split(/[\\/]/u).filter(Boolean);
  return segments.at(-1) ?? directory;
}

/** Shortens a macOS home path to `~/…` for compact display. */
export function compactHomePath(directory: string): string {
  const home = "/Users/";
  if (directory.startsWith(home)) {
    const parts = directory.slice(home.length).split("/");
    return parts.length > 1 ? `~/${parts.slice(1).join("/")}` : "~";
  }
  return directory;
}

function pathSegments(directory: string): string[] {
  return directory.split(/[\\/]/u).filter(Boolean);
}

/**
 * Display names for a set of folders: the folder name, and for names that
 * collide, the shortest run of parent folders that tells them apart
 * (`frontend/src`, `backend/src`). Names never take part in matching.
 */
export function distinctWorkspaceLabels(
  directories: readonly string[],
): ReadonlyMap<string, string> {
  const unique = [...new Set(directories)];
  const depth = new Map(unique.map((directory) => [directory, 1]));
  const label = (directory: string): string => {
    const segments = pathSegments(directory);
    const separator =
      !directory.includes("/") && directory.includes("\\") ? "\\" : "/";
    const taken = segments.slice(-(depth.get(directory) ?? 1));
    return taken.length > 0 ? taken.join(separator) : directory;
  };
  for (;;) {
    const groups = new Map<string, string[]>();
    for (const directory of unique) {
      const key = label(directory).toLowerCase();
      groups.set(key, [...(groups.get(key) ?? []), directory]);
    }
    let grew = false;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const directory of group) {
        const current = depth.get(directory) ?? 1;
        if (current < pathSegments(directory).length) {
          depth.set(directory, current + 1);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return new Map(unique.map((directory) => [directory, label(directory)]));
}

/** The folder above an absolute directory; undefined at the top. */
export function parentDirectory(directory: string): string | undefined {
  const trimmed = directory.replace(/[\\/]+$/u, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return undefined;
  const parent = trimmed.slice(0, cut);
  // "/" and "C:\" keep their separator.
  return parent === "" || /^[a-z]:$/iu.test(parent)
    ? trimmed.slice(0, cut + 1)
    : parent;
}
