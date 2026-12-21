import { useLayoutEffect } from "react";
import type { DesktopBrowser } from "../../../ohbaby-desktop.js";
import type { SidePanelTab } from "../side-pages.js";
import type { SidePanelControls } from "../use-side-panel.js";

/** Stay subscribed when the panel is collapsed or a different tab is in front. */
export function useBrowserTabs(
  browser: DesktopBrowser | undefined,
  tabs: readonly SidePanelTab[],
  setTabState: SidePanelControls["setTabState"],
): void {
  useLayoutEffect(
    () =>
      browser?.onState((page) => {
        setTabState(page.id, "browser", { page });
      }),
    [browser, setTabState],
  );

  // Only membership changes matter to the host. Never clear the list in a
  // component cleanup; unmounting a page just detaches its native view.
  const ids = browser
    ? tabs
        .filter((tab) => tab.kind === "browser")
        .map((tab) => tab.id)
        .sort()
        .join(",")
    : "";
  useLayoutEffect(() => {
    browser?.syncTabs(ids ? ids.split(",") : []);
  }, [browser, ids]);
}
