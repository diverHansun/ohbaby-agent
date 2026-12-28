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
  /** An image of the page on display, as a data URL; null when there is none. */
  readonly capture: (id: string) => Promise<string | null>;
  readonly navigate: (id: string, url: string) => void;
  readonly action: (id: string, action: BrowserAction) => void;
  readonly onState: (listener: (state: BrowserState) => void) => () => void;
}

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "error";

/** Owned by the desktop main process; pages only display it. */
export interface DesktopUpdateState {
  readonly status: DesktopUpdateStatus;
  readonly currentVersion: string;
  /** The version being offered, downloaded or installed. */
  readonly version?: string;
  /** 0-100 while downloading. */
  readonly percent?: number;
  readonly message?: string;
  readonly confirmStop?: boolean;
  readonly cliVersion?: string;
  readonly recovery?: boolean;
  readonly reason?: string;
  readonly reopen?: boolean;
}

export interface DesktopUpdate {
  readonly getState: () => Promise<DesktopUpdateState>;
  readonly subscribe: (
    listener: (state: DesktopUpdateState) => void,
  ) => () => void;
  /** Shows the update window, the only place an install can start. */
  readonly open: () => Promise<void>;
  readonly check: () => Promise<void>;
  /** The `ohbaby` found on the user's PATH; null when absent or unreadable. */
  readonly getCliVersion: () => Promise<string | null>;
}

declare global {
  interface Window {
    readonly ohbabyDesktop?: {
      readonly language?: {
        readonly system: import("./i18n/locale.js").Locale;
        readonly preference: import("./i18n/locale.js").LanguagePreference;
        readonly save: (
          preference: import("./i18n/locale.js").LanguagePreference,
        ) => void;
      };
      /**
       * Waits until the window is visible. True once, when the last service
       * exit left its cleanup unconfirmed.
       */
      readonly takeCleanupNotice?: () => Promise<boolean>;
      readonly browser?: DesktopBrowser;
      readonly update?: DesktopUpdate;
    };
  }
}
