import { useEffect, useState, type ReactElement } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { readableError } from "./error-text.js";

/**
 * The delete warning (dual-workspace-files 06 §1): it names the session
 * files only once their count is known and above zero, so a slow or failed
 * count leaves the plain warning.
 */
export function deleteDescription(sessionFiles: number | undefined): string {
  const files =
    sessionFiles === undefined || sessionFiles === 0
      ? ""
      : `, including ${String(sessionFiles)} session ${sessionFiles === 1 ? "file" : "files"}`;
  return `This will delete the chat and its history${files}. This can’t be undone.`;
}

/**
 * Confirms a permanent delete, from the sidebar or Settings › Archived. It
 * stays open while `onDelete` runs and shows why it failed; the caller closes
 * it on success.
 */
export function DeleteSessionDialog(props: {
  readonly sessionId: string;
  readonly title: string;
  readonly impact: Pick<OhbabyWebRuntime, "archiveImpact">;
  readonly onDelete: () => Promise<void>;
  readonly onCancel: () => void;
}): ReactElement {
  const { impact, sessionId } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionFiles, setSessionFiles] = useState<number>();

  // Counted while the dialog is open; a failure keeps the plain warning.
  useEffect(() => {
    const controller = new AbortController();
    impact.archiveImpact(sessionId, controller.signal).then(
      (count) => {
        if (!controller.signal.aborted) setSessionFiles(count);
      },
      () => undefined,
    );
    return (): void => {
      controller.abort();
    };
  }, [impact, sessionId]);

  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.onDelete();
    } catch (cause) {
      setError(
        readableError(cause instanceof Error ? cause.message : String(cause)),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title="Delete this chat permanently?"
      subject={props.title}
      description={deleteDescription(sessionFiles)}
      confirmLabel="Delete"
      danger
      busy={busy}
      error={error}
      onCancel={props.onCancel}
      onConfirm={() => {
        void confirm();
      }}
    />
  );
}
