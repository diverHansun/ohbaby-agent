const STORAGE_KEY = "ohbaby.web.todo.expanded.v1";

/** Expanded until the user collapses it; the last choice then applies to every session. */
export function initialTodoDockExpanded(): boolean {
  try {
    return globalThis.localStorage.getItem(STORAGE_KEY) !== "false";
  } catch {
    return true;
  }
}

export function rememberTodoDockExpanded(expanded: boolean): void {
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, String(expanded));
  } catch {
    // Remembering the todo dock is a convenience only.
  }
}
