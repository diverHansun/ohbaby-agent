import { t } from "../../i18n/index.js";
import type { UiRemoteWorkspace, UiSshRequest } from "ohbaby-sdk";
import type { ReactElement } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { parentDirectory } from "../workspace/workspace-labels.js";
import { RemoteFolderDialog } from "./RemoteFolderDialog.js";
import { SshResumeDialog } from "./SshResumeDialog.js";

/**
 * The change that makes `directory` an SSH chat's primary folder, by the rule
 * of local moves: a folder the chat already has changes places with the
 * primary one, a new one replaces it.
 */
export function remoteMove(
  sessionId: string,
  remote: UiRemoteWorkspace,
  target: { readonly directory: string; readonly selectionId?: string },
): Extract<UiSshRequest, { action: "update" }> {
  const ids = remote.directories.map(({ id }) => id);
  const known = remote.directories.find(
    ({ path }) => path === target.directory,
  )?.id;
  if (known === undefined && target.selectionId === undefined)
    throw new Error(t("ssh.chooseAgain"));
  return {
    action: "update",
    sessionId,
    accessVersion: remote.accessVersion,
    expectedIds: ids,
    directories:
      known === undefined
        ? [
            { selectionId: target.selectionId ?? "" },
            ...ids.slice(1).map((id) => ({ id })),
          ]
        : [known, ...ids.filter((id) => id !== known)].map((id) => ({ id })),
  };
}

/** Moves an SSH chat to a folder picked and confirmed on its own device. */
export function RemoteMoveDialog(props: {
  readonly runtime: Pick<OhbabyWebRuntime, "ssh" | "changeRemoteSession">;
  readonly sessionId: string;
  readonly remote: UiRemoteWorkspace;
  readonly startDirectory?: string;
  readonly onPasswordUnsaved: () => void;
  readonly onClose: () => void;
}): ReactElement {
  const { runtime, sessionId, remote } = props;
  if (remote.disconnected)
    return (
      <SshResumeDialog
        runtime={runtime}
        sessionId={sessionId}
        remote={remote}
        onClose={props.onClose}
      />
    );
  const primary = remote.directories.at(0)?.path;
  const directory =
    props.startDirectory ??
    (primary === undefined ? undefined : parentDirectory(primary));
  return (
    <RemoteFolderDialog
      onPasswordUnsaved={props.onPasswordUnsaved}
      ssh={runtime.ssh}
      title={t("ssh.chooseOn", { device: remote.label })}
      request={{
        action: "browse",
        sessionId,
        ...(directory === undefined ? {} : { directory }),
      }}
      onChoose={async (choice) => {
        if (choice.directory !== primary)
          await runtime.changeRemoteSession(
            remoteMove(sessionId, remote, choice),
          );
        runtime.ssh.release(choice.operationId);
        props.onClose();
      }}
      onClose={props.onClose}
    />
  );
}
