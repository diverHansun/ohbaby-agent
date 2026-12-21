/** Only the trusted desktop app window receives this bridge. */
export interface BrowserState {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly error?: string;
}

/** Bounds in the app window's client CSS pixels. */
export interface BrowserRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type BrowserAction = "back" | "forward" | "reload" | "stop" | "external";

export interface DesktopBrowser {
  readonly syncTabs: (ids: string[]) => void;
  readonly show: (id: string, rect: BrowserRect) => void;
  readonly hide: (id: string) => void;
  readonly navigate: (id: string, url: string) => void;
  readonly action: (id: string, action: BrowserAction) => void;
  readonly onState: (listener: (state: BrowserState) => void) => () => void;
}

declare global {
  interface Window {
    readonly ohbabyDesktop?: { readonly browser?: DesktopBrowser };
  }
}
