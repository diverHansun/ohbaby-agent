import { t } from "../../i18n/index.js";
import type { UiRemoteWorkspace } from "ohbaby-sdk";
import { type ReactElement, useState } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { sshErrorText } from "./ssh-text.js";

/**
 * Stands in for a step that needs the device while the chat is disconnected.
 * Resuming only gives the access back; the caller then shows that step.
 */
export function SshResumeDialog(props: {
  readonly runtime: Pick<OhbabyWebRuntime, "changeRemoteSession">;
  readonly sessionId: string;
  readonly remote: UiRemoteWorkspace;
  readonly onClose: () => void;
}): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const resume = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await props.runtime.changeRemoteSession({
        action: "restoreAccess",
        sessionId: props.sessionId,
        accessVersion: props.remote.accessVersion,
      });
    } catch (cause) {
      setError(sshErrorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog
      form
      title={props.remote.label}
      description={t("ssh.disconnected")}
      confirmLabel={t("ssh.resume")}
      busy={busy}
      error={error}
      onConfirm={() => void resume()}
      onCancel={props.onClose}
    />
  );
}
