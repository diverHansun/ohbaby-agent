import { t } from "../../i18n/index.js";
import type { UiSshRequest, UiSshTarget } from "ohbaby-sdk";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { RemoteDraft } from "../../store/draft.js";
import { RemoteFolderDialog } from "./RemoteFolderDialog.js";
import { SshConnectionDialog } from "./SshConnectionDialog.js";
import { SshLoginDialog } from "./SshLoginDialog.js";
import { sshAddress } from "./ssh-text.js";
import type { SshSecret } from "./use-ssh-login.js";

type Browse = Extract<UiSshRequest, { action: "browse" }>;

type Open =
  | {
      readonly kind: "folder";
      readonly label: string;
      readonly request: Browse;
    }
  | { readonly kind: "add"; readonly passwordSupported: boolean }
  | {
      readonly kind: "session-login";
      readonly label: string;
      readonly sessionId: string;
      readonly onLogin: () => void;
    };

export interface SshDialogs {
  /** Connects to a device and picks the new chat's first folder there. */
  readonly connect: (
    label: string,
    from: UiSshTarget | { readonly groupId: string },
    secret?: SshSecret,
  ) => void;
  readonly add: (passwordSupported: boolean) => void;
  /** Asks for what an open chat's device needs; `onLogin` once it let us in. */
  readonly loginToSession: (
    label: string,
    sessionId: string,
    onLogin: () => void,
  ) => void;
  readonly dialogs: ReactNode;
}

/**
 * The SSH cards the composer and sidebar open, one at a time. They sit at the
 * shell, so a composer that reconnects underneath does not lose them.
 */
export function useSshDialogs(
  runtime: OhbabyWebRuntime,
  remote: RemoteDraft | undefined,
  onPasswordUnsaved: () => void,
  onDraftLogin?: () => void,
): SshDialogs {
  const { ssh } = runtime;
  const [open, setOpen] = useState<Open>();
  const close = useCallback((): void => {
    setOpen(undefined);
  }, []);
  const connect = useCallback<SshDialogs["connect"]>((label, from, secret) => {
    setOpen({
      kind: "folder",
      label,
      request: {
        action: "browse",
        draftId: globalThis.crypto.randomUUID(),
        ...from,
        ...secret,
      },
    });
  }, []);
  const loginNeeded = remote?.loginNeeded === true;
  // A login question for the message just sent replaces any other card.
  useEffect(() => {
    if (loginNeeded) setOpen(undefined);
  }, [loginNeeded]);

  let dialogs: ReactNode = null;
  if (remote && loginNeeded) {
    const done = (): void => {
      const current = runtime.draft.getSnapshot().remote;
      if (current?.loginNeeded)
        runtime.draft.setRemote({ ...current, loginNeeded: undefined });
    };
    dialogs = (
      <SshLoginDialog
        key={remote.draftId}
        ssh={ssh}
        title={t("ssh.loginTo", { device: sshAddress(remote.target) })}
        request={{
          action: "browse",
          draftId: remote.draftId,
          deviceId: remote.deviceId,
          ...remote.target,
          directory: remote.folders[0].directory,
        }}
        onResult={async (result) => {
          if (result.kind !== "directory") return undefined;
          try {
            // Confirming the folders also clears the login request.
            await runtime.confirmRemoteDraft(result.operationId);
            onDraftLogin?.();
          } catch (error) {
            ssh.release(result.operationId);
            throw error;
          }
          // The dialog is gone by now.
          if (result.passwordSaveFailed) onPasswordUnsaved();
          return undefined;
        }}
        onClose={done}
      />
    );
  } else if (open?.kind === "folder")
    dialogs = (
      <RemoteFolderDialog
        key={"draftId" in open.request ? open.request.draftId : undefined}
        ssh={ssh}
        title={t("ssh.chooseOn", { device: open.label })}
        request={open.request}
        onChoose={async (choice) => {
          await runtime.saveRemoteDraft(
            {
              draftId:
                "draftId" in open.request
                  ? open.request.draftId
                  : globalThis.crypto.randomUUID(),
              label: choice.label,
              deviceId: choice.deviceId,
              target: choice.target,
              folders: [
                {
                  directory: choice.directory,
                  confirmed: {
                    operationId: choice.operationId,
                    selectionId: choice.selectionId,
                  },
                },
              ],
            },
            "groupId" in open.request ? "new" : undefined,
          );
          close();
        }}
        onPasswordUnsaved={onPasswordUnsaved}
        onClose={close}
      />
    );
  else if (open?.kind === "add")
    dialogs = (
      <SshConnectionDialog
        ssh={ssh}
        passwordSupported={open.passwordSupported}
        onSaved={({ target, secret, passwordSaveFailed }) => {
          if (passwordSaveFailed) onPasswordUnsaved();
          connect(sshAddress(target), target, secret);
        }}
        onClose={close}
      />
    );
  else if (open?.kind === "session-login")
    dialogs = (
      <SshLoginDialog
        key={open.sessionId}
        ssh={ssh}
        title={t("ssh.loginTo", { device: open.label })}
        request={{ action: "login", sessionId: open.sessionId }}
        onResult={(result) => {
          if (result.kind !== "login") return Promise.resolve(undefined);
          open.onLogin();
          return Promise.resolve(t("ssh.account", { account: result.account }));
        }}
        onClose={close}
      />
    );

  return {
    connect,
    add: useCallback((passwordSupported) => {
      setOpen({ kind: "add", passwordSupported });
    }, []),
    loginToSession: useCallback((label, sessionId, onLogin) => {
      setOpen({ kind: "session-login", label, sessionId, onLogin });
    }, []),
    dialogs,
  };
}
