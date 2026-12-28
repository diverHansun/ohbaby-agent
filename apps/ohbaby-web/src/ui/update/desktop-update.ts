import { t } from "../../i18n/index.js";
import { useEffect, useState } from "react";
import type {
  DesktopUpdate,
  DesktopUpdateState,
} from "../../ohbaby-desktop.js";

/** The app's updater; undefined in a browser, where nothing about it shows. */
export function desktopUpdate(): DesktopUpdate | undefined {
  return typeof window === "undefined"
    ? undefined
    : window.ohbabyDesktop?.update;
}

/** Live update state, or null before the first answer and outside the app. */
export function useDesktopUpdate(): DesktopUpdateState | null {
  const [state, setState] = useState<DesktopUpdateState | null>(null);
  useEffect(() => {
    const update = desktopUpdate();
    if (!update) return;
    let settled = false;
    const receive = (next: DesktopUpdateState): void => {
      settled = true;
      setState(next);
    };
    const unsubscribe = update.subscribe(receive);
    // A pushed state is newer than the answer to this read.
    update.getState().then(
      (first) => {
        if (!settled) receive(first);
      },
      () => undefined,
    );
    return (): void => {
      settled = true;
      unsubscribe();
    };
  }, []);
  return state;
}

export function openUpdateWindow(): void {
  // The window reports its own problems; there is nothing to add here.
  desktopUpdate()
    ?.open()
    .catch(() => undefined);
}

/**
 * What the app offers to do next, or null when there is no update. A failed
 * download or a later check keeps the offer while its version is known.
 */
export function updateLabel(state: DesktopUpdateState): string | null {
  switch (state.status) {
    case "downloading":
      return state.percent === undefined
        ? t("update.downloading")
        : t("update.percent", { percent: updatePercent(state) });
    case "ready":
      return state.cliStatus === "preparing"
        ? t("update.preparing")
        : t("update.restart");
    case "installing":
      return t("update.installing");
    case "available":
    case "checking":
    case "error":
      return state.version
        ? t("update.version", { version: state.version })
        : null;
    case "idle":
      return null;
  }
}

export function updatePercent(state: DesktopUpdateState): number {
  return Math.floor(Math.min(100, Math.max(0, state.percent ?? 0)));
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/u;

/** Below zero when `left` is older; null when either is not a version. */
export function compareVersions(left: string, right: string): number | null {
  const a = VERSION.exec(left.trim());
  const b = VERSION.exec(right.trim());
  if (!a || !b) return null;
  for (const part of [1, 2, 3]) {
    const difference = Number(a[part]) - Number(b[part]);
    if (difference !== 0) return difference;
  }
  // A prerelease comes before its release.
  const [before, after] = [a.at(4), b.at(4)];
  if (before === after) return 0;
  if (before === undefined) return 1;
  if (after === undefined) return -1;
  return before.localeCompare(after, "en", { numeric: true });
}
