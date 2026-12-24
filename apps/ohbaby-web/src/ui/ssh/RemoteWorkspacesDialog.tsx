import { t } from "../../i18n/index.js";
import type { UiRemoteWorkspace, UiWorkspaceSelection } from "ohbaby-sdk";
import { type ReactElement, useEffect, useMemo, useRef } from "react";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import type { WorkspaceSaveResult } from "../../runtime/session-workspaces.js";
import type { RemoteDraft } from "../../store/draft.js";
import { isDaemonRequestError } from "../../api/daemon/http.js";
import { WorkspacesDialog } from "../workspace/WorkspacesDialog.js";
import {
  type RemoteFolderChoice,
  RemoteFolderDialog,
} from "./RemoteFolderDialog.js";
import { SshResumeDialog } from "./SshResumeDialog.js";
import { sshAddress, sshErrorText } from "./ssh-text.js";

export type RemoteWorkspacesOwner =
  | { readonly kind: "draft"; readonly remote: RemoteDraft }
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly remote: UiRemoteWorkspace;
    };

/** The chat's device folders in the shape the local folder controls use. */
export function remoteSelection(
  owner: RemoteWorkspacesOwner,
): UiWorkspaceSelection {
  const directories =
    owner.kind === "draft"
      ? owner.remote.folders.map((folder) => folder.directory)
      : owner.remote.directories.map((directory) => directory.path);
  return {
    workspaceDirectory: directories.at(0) ?? null,
    additionalWorkspaceDirectories: directories.slice(1),
  };
}

/**
 * `Workspaces for this chat` for a chat on an SSH device. Existing folders
 * keep the host's ids; an added one goes in with the confirmation it got here.
 */
export function RemoteWorkspacesDialog(props: {
  readonly runtime: OhbabyWebRuntime;
  readonly owner: RemoteWorkspacesOwner;
  /** Other folders used on this device. */
  readonly recentFolders: readonly string[];
  readonly onPasswordUnsaved: () => void;
  readonly onClose: () => void;
}): ReactElement {
  const { runtime, owner } = props;
  const picked = useRef(new Map<string, RemoteFolderChoice>());
  useEffect(() => {
    const choices = picked.current;
    return (): void => {
      for (const choice of choices.values())
        runtime.ssh.release(choice.operationId);
      choices.clear();
    };
  }, [runtime]);
  const selection = useMemo(() => remoteSelection(owner), [owner]);

  const save = async (
    next: UiWorkspaceSelection,
  ): Promise<WorkspaceSaveResult> => {
    const directories = [
      ...(next.workspaceDirectory === null ? [] : [next.workspaceDirectory]),
      ...next.additionalWorkspaceDirectories,
    ];
    const known = <T,>(value: T | undefined): T => {
      if (value === undefined) throw new Error(t("ssh.chooseAgain"));
      return value;
    };
    try {
      if (owner.kind === "draft") {
        await runtime.saveRemoteDraft({
          ...owner.remote,
          folders: directories.map((directory) => {
            const choice = picked.current.get(directory);
            if (choice)
              return {
                directory,
                confirmed: {
                  operationId: choice.operationId,
                  selectionId: choice.selectionId,
                },
              };
            return known(
              owner.remote.folders.find(
                (folder) => folder.directory === directory,
              ),
            );
          }),
        });
        // The draft holds these operations now.
        for (const directory of directories) picked.current.delete(directory);
      } else {
        await runtime.changeRemoteSession({
          action: "update",
          sessionId: owner.sessionId,
          accessVersion: owner.remote.accessVersion,
          expectedIds: owner.remote.directories.map(({ id }) => id),
          directories: directories.map((directory) => {
            const current = owner.remote.directories.find(
              ({ path }) => path === directory,
            );
            return current
              ? { id: current.id }
              : {
                  selectionId: known(picked.current.get(directory)).selectionId,
                };
          }),
        });
        // The host ended every operation of this chat with the change.
        picked.current.clear();
      }
      return { status: "saved" };
    } catch (error) {
      if (
        owner.kind === "session" &&
        isDaemonRequestError(error) &&
        error.code === "WORKSPACE_MOVE_STALE"
      ) {
        await runtime.refreshCatalog();
        const remote = runtime.catalog
          .getSnapshot()
          .sessions.find((row) => row.id === owner.sessionId)?.remoteWorkspace;
        if (remote)
          return {
            status: "changed",
            selection: remoteSelection({ ...owner, remote }),
          };
      }
      return { status: "failed", error: new Error(sshErrorText(error)) };
    }
  };

  return (
    <WorkspacesDialog
      selection={selection}
      recentFolders={props.recentFolders}
      unavailable={[]}
      directoryPicker={runtime}
      remotePicker={({ startDirectory, onClose, onSelect }) =>
        owner.kind === "session" && owner.remote.disconnected ? (
          <SshResumeDialog
            runtime={runtime}
            sessionId={owner.sessionId}
            remote={owner.remote}
            onClose={onClose}
          />
        ) : (
          <RemoteFolderDialog
            onPasswordUnsaved={props.onPasswordUnsaved}
            ssh={runtime.ssh}
            title={t("ssh.open", {
              device:
                owner.kind === "draft"
                  ? sshAddress(owner.remote.target)
                  : owner.remote.label,
            })}
            request={{
              action: "browse",
              ...(startDirectory === undefined
                ? {}
                : { directory: startDirectory }),
              ...(owner.kind === "session"
                ? { sessionId: owner.sessionId }
                : {
                    draftId: owner.remote.draftId,
                    deviceId: owner.remote.deviceId,
                    ...owner.remote.target,
                  }),
            }}
            onChoose={(choice) => {
              const previous = picked.current.get(choice.directory);
              if (previous) runtime.ssh.release(previous.operationId);
              picked.current.set(choice.directory, choice);
              return onSelect(choice.directory);
            }}
            onClose={onClose}
          />
        )
      }
      onSave={save}
      onClose={props.onClose}
    />
  );
}
