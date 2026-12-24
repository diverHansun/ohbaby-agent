import { t } from "../../i18n/index.js";
import type { UiSshRequest } from "ohbaby-sdk";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { sshErrorText } from "./ssh-text.js";
import {
  type SshLoginResult,
  useSshLogin,
  useSshLoginStep,
} from "./use-ssh-login.js";

/**
 * Logs in to a device that is already chosen: a connection test, or an open
 * chat or draft that needs its login again. The target cannot change here.
 */
export function SshLoginDialog(props: {
  readonly ssh: SshApi;
  readonly title: string;
  readonly request: UiSshRequest;
  /** Resolves to a sentence to show, or closes the dialog itself. */
  readonly onResult: (result: SshLoginResult) => Promise<string | undefined>;
  readonly onClose: () => void;
}): ReactElement {
  const [done, setDone] = useState<string>();
  const [error, setError] = useState<string>();
  const [unsaved, setUnsaved] = useState(false);
  const login = useSshLogin(props.ssh, (result) => {
    setUnsaved(result.kind === "login" && result.passwordSaveFailed === true);
    props.onResult(result).then(setDone, (cause: unknown) => {
      setError(sshErrorText(cause));
    });
  });
  const step = useSshLoginStep(login);
  const request = useRef(props.request);
  const { start } = login;
  const startRef = useRef(start);
  startRef.current = start;
  useEffect(() => {
    startRef.current(request.current);
  }, []);
  const failed =
    error ?? (login.state.status === "failed" ? login.state.message : null);
  return (
    <ConfirmDialog
      form
      title={props.title}
      error={failed}
      finished={done !== undefined && failed === null}
      confirmLabel={
        failed !== null
          ? t("ssh.retry")
          : done === undefined
            ? (step?.confirmLabel ?? t("common.done"))
            : t("common.done")
      }
      confirmDisabled={
        failed === null && done === undefined && (step?.confirmDisabled ?? true)
      }
      onConfirm={() => {
        if (failed !== null) {
          setError(undefined);
          start(request.current);
        } else if (done !== undefined) props.onClose();
        else step?.onConfirm();
      }}
      onCancel={props.onClose}
    >
      {done === undefined ? (
        step?.body
      ) : (
        <p role="status">
          {done}
          {unsaved ? ` ${t("ssh.passwordUnsaved")}` : null}
        </p>
      )}
    </ConfirmDialog>
  );
}
