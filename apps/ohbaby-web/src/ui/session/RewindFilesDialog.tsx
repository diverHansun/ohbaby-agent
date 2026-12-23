import { t, plural } from "../../i18n/index.js";
import type { UiPreviewRewindResult } from "ohbaby-sdk";
import { type ReactElement, useState } from "react";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";

export function remoteRewindNotice(
  writes: NonNullable<UiPreviewRewindResult["remoteWrites"]>,
): string {
  const kept = writes.retained ? t("rewind.kept") : t("rewind.remote");
  if (!writes.pending) return kept;
  return writes.pending === 1
    ? t("rewind.pendingOne", { kept })
    : t("rewind.pendingMany", { kept, count: writes.pending });
}

type FileIssue =
  | UiPreviewRewindResult["conflicts"][number]
  | UiPreviewRewindResult["unavailable"][number];

/** What Confirm sends with the edit: no `files` rewinds the conversation only. */
export interface RewindFilesChoice {
  readonly files?: "restore" | "force";
}

/**
 * Asks before an edit rewinds turns that changed files (rewind files 00 §2).
 * It shows only how many files changed and `Rewind files`, unchecked each
 * time it opens. Paths show only once the box is checked and some files can't
 * be restored as planned; then the user overwrites, keeps the files, or cancels.
 */
export function RewindFilesDialog(props: {
  readonly preview: UiPreviewRewindResult;
  /** Shown paths are relative to this folder when inside it. */
  readonly workingDirectory?: string;
  /** Why the dialog asks again, e.g. files changed since the last preview. */
  readonly notice?: string;
  readonly busy: boolean;
  readonly onConfirm: (choice: RewindFilesChoice) => void;
  readonly onCancel: () => void;
}): ReactElement {
  const REASONS: Readonly<Record<FileIssue["reason"], string>> = {
    modified: t("rewind.modified"),
    "outside-workspace": t("rewind.outside"),
    "no-backup": t("rewind.missing"),
    "backup-lost": t("rewind.lost"),
    "not-a-file": t("rewind.notFile"),
    unreadable: t("rewind.unreadable"),
  };
  const [rewindFiles, setRewindFiles] = useState(false);
  const count = props.preview.changedFileCount;
  const remote = props.preview.remoteWrites;
  const issues: readonly FileIssue[] = [
    ...props.preview.conflicts,
    ...props.preview.unavailable,
  ];
  const overwrite = rewindFiles && issues.length > 0;
  const root = props.workingDirectory?.replace(/\/+$/u, "");
  const shown = (path: string): string =>
    root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  return (
    <ConfirmDialog
      title={t("rewind.title")}
      description={t(
        remote
          ? plural(count) === "one"
            ? "rewind.localOne"
            : "rewind.localMany"
          : plural(count) === "one"
            ? "rewind.one"
            : "rewind.many",
        { count },
      )}
      busy={props.busy}
      error={props.notice}
      danger={overwrite}
      wide={overwrite}
      confirmLabel={overwrite ? t("rewind.overwrite") : t("common.confirm")}
      secondary={
        overwrite
          ? {
              label: t("rewind.only"),
              onClick: (): void => {
                props.onConfirm({});
              },
            }
          : undefined
      }
      onConfirm={() => {
        props.onConfirm(
          rewindFiles ? { files: issues.length > 0 ? "force" : "restore" } : {},
        );
      }}
      onCancel={props.onCancel}
    >
      {remote ? <p>{remoteRewindNotice(remote)}</p> : null}
      <label className="ohb-confirm-check">
        <input
          type="checkbox"
          checked={rewindFiles}
          disabled={props.busy}
          onChange={(event) => {
            setRewindFiles(event.target.checked);
          }}
        />
        {remote ? t("rewind.local") : t("rewind.files")}
      </label>
      {overwrite ? (
        <>
          <p>{t("rewind.warning")}</p>
          <ul className="ohb-confirm-files" aria-label={t("rewind.affected")}>
            {issues.map((issue) => (
              <li key={issue.path}>
                <code title={issue.path}>{shown(issue.path)}</code>
                <span>{REASONS[issue.reason]}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </ConfirmDialog>
  );
}
