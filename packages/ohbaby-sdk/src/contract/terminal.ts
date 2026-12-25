import type { UiWorkspaceSelection } from "./global-sessions.js";

/** Only the server assigns draft IDs. A terminal belongs to at most one owner. */
export interface TerminalOwner {
  readonly sessionId?: string;
  readonly draftId?: string;
}

export interface TerminalCreateRequest extends TerminalOwner {
  readonly cols: number;
  readonly rows: number;
  readonly draft?: UiWorkspaceSelection;
}

/** Workspace-header terminals have no owner. Session terminals follow their root session. */
export interface TerminalInfo extends TerminalOwner {
  readonly id: string;
  readonly remoteLabel?: string;
  /** Only returned by the explicit draft recovery list on a trusted page. */
  readonly deviceId?: string;
  readonly target?: import("./ssh.js").UiSshTarget;
  readonly directory: string;
  readonly title: string;
  readonly shell: string;
  readonly createdAt: number;
  readonly state:
    | "starting"
    | "running"
    | "closing"
    | "close_failed"
    | "exited";
  readonly disconnected?: boolean;
  readonly error?: string;
  readonly errorCode?: string;
}

export type TerminalClientMessage =
  | { readonly type: "input"; readonly data: string }
  | { readonly type: "resize"; readonly cols: number; readonly rows: number };

export type TerminalServerMessage =
  | {
      readonly type: "snapshot";
      readonly data: string;
      readonly cols: number;
      readonly rows: number;
    }
  | { readonly type: "output"; readonly data: string }
  | { readonly type: "error"; readonly code: string; readonly message: string }
  | {
      readonly type: "exit";
      readonly exitCode: number;
      readonly signal?: number;
      readonly disconnected?: boolean;
    };

export const TERMINAL_PROTOCOL = "ohbaby.terminal.v1";
export const TERMINAL_TOKEN_PREFIX = "ohbaby.bearer.";
export const TERMINAL_SSH_PREFIX = "ohbaby.ssh.";
export const TERMINAL_MAX_INPUT_BYTES = 65_536;
export const TERMINAL_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
export const TERMINAL_ERROR_CODES = {
  INVALID_REQUEST: "TERMINAL_INVALID_REQUEST",
  LIMIT_REACHED: "TERMINAL_LIMIT_REACHED",
  UNAVAILABLE: "TERMINAL_UNAVAILABLE",
  BUSY: "TERMINAL_BUSY",
  NOT_FOUND: "TERMINAL_NOT_FOUND",
  CLOSE_FAILED: "TERMINAL_CLOSE_FAILED",
  STOPPING: "TERMINAL_STOPPING",
  LOOPBACK_ONLY: "TERMINAL_LOOPBACK_ONLY",
} as const;
export const TERMINAL_CLOSE_CODES = {
  NORMAL: 1000,
  UNAUTHORIZED: 4401,
  NOT_FOUND: 4404,
  OVERFLOW: 4408,
} as const;
