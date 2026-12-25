import { isNarrowViewport } from "../shared/viewport.js";

const STORAGE_KEY = "ohbaby.web.side-panel.v2";
export const SIDE_PANEL_MIN_WIDTH = 320;
export const SIDE_PANEL_MAX_WIDTH = 960;
export const SIDE_PANEL_DEFAULT_WIDTH = 600;

export function clampSidePanelWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDE_PANEL_DEFAULT_WIDTH;
  return Math.round(
    Math.min(SIDE_PANEL_MAX_WIDTH, Math.max(SIDE_PANEL_MIN_WIDTH, width)),
  );
}

/**
 * Only the width survives a reload; the panel itself always starts closed.
 */
export function initialSidePanelWidth(): number {
  try {
    const raw = globalThis.localStorage.getItem(STORAGE_KEY);
    if (!raw) return SIDE_PANEL_DEFAULT_WIDTH;
    const value = JSON.parse(raw) as { readonly width?: unknown };
    return clampSidePanelWidth(Number(value.width));
  } catch {
    return SIDE_PANEL_DEFAULT_WIDTH;
  }
}

export function rememberSidePanelWidth(width: number): void {
  if (isNarrowViewport()) return;
  try {
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ width }));
  } catch {
    // Remembering the width is a convenience only.
  }
}
