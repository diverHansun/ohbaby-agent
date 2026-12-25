import { History } from "lucide-react";
import { type ReactElement, useState } from "react";
import type { TerminalInfo } from "ohbaby-sdk";
import { useI18n } from "../../../i18n/index.js";
import type { OhbabyWebRuntime } from "../../../runtime/index.js";
import { ConfirmDialog } from "../../shared/ConfirmDialog.js";
import { IconButton } from "../../shared/IconButton.js";
import { actionErrorText } from "../../ssh/ssh-text.js";

/** Metadata only until the user chooses a terminal and restores its draft. */
export function DraftTerminalRecovery({
  runtime,
}: {
  runtime: OhbabyWebRuntime;
}): ReactElement | null {
  const { t } = useI18n();
  const [terminals, setTerminals] = useState<readonly TerminalInfo[]>();
  const [id, setId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string>();
  const { terminals: api, draftPanels: draft } = runtime;
  if (
    !api.listDrafts ||
    !draft ||
    draft.snapshot().id ||
    !runtime.ssh.available
  )
    return null;
  const selected = terminals?.find((item) => item.id === id) ?? terminals?.[0];
  const run = (action: () => Promise<void>): void => {
    setError(undefined);
    setBusy(true);
    void action()
      .catch((cause: unknown) => {
        setError(actionErrorText(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  const dismiss = (): void => {
    setClosing(false);
    setTerminals(undefined);
    setId(undefined);
    setError(undefined);
  };
  const confirm = async (): Promise<void> => {
    const draftId = selected?.draftId;
    if (!selected || !draftId) return;
    if (closing) {
      await api.close(selected.id, true, { draftId });
      dismiss();
      return;
    }
    if (selected.remoteLabel && selected.target && selected.deviceId) {
      await runtime.saveRemoteDraft({
        draftId: crypto.randomUUID(),
        label: selected.remoteLabel,
        target: selected.target,
        deviceId: selected.deviceId,
        folders: [{ directory: selected.directory }],
      });
    } else if (!selected.remoteLabel) {
      await runtime.saveDraftWorkspaces({
        workspaceDirectory: selected.directory,
        additionalWorkspaceDirectories: [],
      });
    } else throw new Error(t("ssh.unverified"));
    await draft.register(async () => {
      const check = async (): Promise<TerminalInfo> => {
        const records = await api.list({ draftId });
        const found = records.find(
          (entry) =>
            entry.id === selected.id &&
            entry.draftId === draftId &&
            entry.state !== "exited",
        );
        if (!found) throw new Error(t("panel.term.ended"));
        return found;
      };
      return runtime.withPanelDraft ? runtime.withPanelDraft(check) : check();
    });
    dismiss();
  };
  return (
    <>
      <IconButton
        label={t("panel.term.recover")}
        disabled={busy}
        onClick={() => {
          setTerminals([]);
          run(async () => {
            setTerminals((await api.listDrafts?.()) ?? []);
          });
        }}
      >
        <History size={14} aria-hidden="true" />
      </IconButton>
      {terminals && (
        <ConfirmDialog
          form
          title={t(closing ? "shell.closeTerminal" : "panel.term.recover")}
          error={error}
          busy={busy}
          confirmLabel={t(closing ? "common.close" : "common.open")}
          confirmDisabled={!selected}
          onConfirm={() => {
            run(confirm);
          }}
          onCancel={dismiss}
          danger={closing}
          secondary={
            selected && !closing
              ? {
                  label: t("shell.closeTerminal"),
                  onClick: (): void => {
                    setClosing(true);
                  },
                }
              : undefined
          }
          description={
            closing && selected?.remoteLabel
              ? t("panel.term.closeRemote")
              : !selected && !busy && !error
                ? t("shared.noMatches")
                : undefined
          }
        >
          {selected && (
            <select
              aria-label={t("panel.terminal")}
              className="ohb-terminal-recovery"
              value={selected.id}
              disabled={closing || busy}
              onChange={(event) => {
                setId(event.currentTarget.value);
              }}
            >
              {terminals.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.remoteLabel ?? t("ssh.local")} · {entry.directory} ·{" "}
                  {new Date(entry.createdAt).toLocaleString()}
                </option>
              ))}
            </select>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}
