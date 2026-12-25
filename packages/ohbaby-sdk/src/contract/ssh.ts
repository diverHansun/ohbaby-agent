/** The host owns connections. IDs never grant filesystem access by themselves. */
export interface UiRemoteWorkspace {
  readonly label: string;
  readonly disconnected: boolean;
  readonly accessVersion: number;
  readonly directories: readonly {
    readonly id: string;
    readonly path: string;
    readonly groupId: string;
  }[];
}
export interface UiSshTarget {
  /** A literal alias, host or user@host. Omitted user/port use OpenSSH defaults. */
  readonly host: string;
  /** Use with a bare host only. */
  readonly user?: string;
  readonly port?: number;
}
export interface UiSshConnection extends UiSshTarget {
  readonly label: string;
  readonly id: string;
  readonly hidden?: boolean;
  readonly hasSavedPassword?: boolean;
}
export interface UiSshGroup {
  /** Last update of the most recent session, Unix milliseconds. */
  readonly updatedAt: number;
  readonly label: string;
  readonly path: string;
  readonly groupId: string;
}
export interface UiSshSelection {
  readonly draftId: string;
  readonly selections: readonly string[];
}
interface Login {
  readonly rememberPassword?: boolean;
  readonly password?: string;
}
interface SessionEdit {
  readonly sessionId: string;
  readonly accessVersion: number;
}
export type UiSshRequest =
  | { action: "list" }
  | { action: "aliases" }
  | ({ action: "save"; id?: string } & UiSshTarget)
  | { action: "setHidden"; id: string; hidden: boolean }
  | { action: "delete" | "forgetPassword"; id: string }
  | ({ action: "test" } & UiSshTarget & Login)
  | ({ action: "login"; sessionId: string } & Login)
  | ({ action: "browse"; directory?: string } & Login &
      (
        | { sessionId: string }
        | ({ draftId: string; deviceId?: string } & (
            | UiSshTarget
            | { groupId: string }
          ))
      ))
  | ({ action: "continue"; operationId: string; trust?: true } & Login)
  | { action: "cancel"; operationId: string }
  | {
      action: "listDirectory" | "confirm";
      operationId: string;
      directory: string;
    }
  | ({
      action: "update";
      expectedIds: readonly string[];
      directories: readonly ({ id: string } | { selectionId: string })[];
    } & SessionEdit)
  | ({ action: "restoreAccess" } & SessionEdit)
  | ({ action: "watch"; revision?: number; retry?: true } & (
      | { sessionId: string }
      | { terminalDraftId: string }
      | { draft: import("./global-sessions.js").UiWorkspaceSelection }
    ));
export type UiSshResult =
  | {
      kind: "connection";
      code?: string;
      state: "idle" | "online" | "offline" | "unavailable";
      revision: number;
    }
  | { kind: "aliases"; aliases: readonly string[] }
  | {
      kind: "connections";
      connections: readonly UiSshConnection[];
    }
  | {
      kind: "fingerprint";
      operationId: string;
      host: string;
      port: number;
      keyType: string;
      fingerprint: string;
    }
  | { kind: "password"; operationId: string; host: string; account: string }
  | {
      kind: "login";
      passwordSaveFailed?: boolean;
      account: string;
      remoteWorkspace?: UiRemoteWorkspace;
    }
  | { kind: "cancelled" }
  | {
      kind: "directory";
      passwordSaveFailed?: boolean;
      operationId: string;
      label: string;
      deviceId: string;
      target: UiSshTarget;
      directory: string;
      home: string;
      parent: string | null;
      children: readonly { name: string; directory: string }[];
      skipped: number;
    }
  | {
      kind: "selection";
      passwordSaveFailed?: boolean;
      operationId: string;
      selectionId: string;
      directory: string;
    }
  | {
      kind: "session";
      session: import("./global-sessions.js").UiGlobalSession;
    };
export const SSH_MANAGEMENT_HEADER = "X-Ohbaby-SSH-Management";
