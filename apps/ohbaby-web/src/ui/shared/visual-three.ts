import source from "virtual:three-source";

/**
 * Three.js as one classic script that defines the global `THREE`. This is the
 * only file that imports it, and it is itself imported on demand, so the text
 * (about 760 KB) stays out of the first load. Vite's `threeSource` plugin
 * provides the module; unit tests, which run without it, mock this file.
 */
export function loadThreeSource(): string {
  return source;
}
