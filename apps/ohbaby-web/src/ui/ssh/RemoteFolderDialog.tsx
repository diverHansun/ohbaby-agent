import { t } from "../../i18n/index.js";
import { ChevronRight, Folder } from "lucide-react";
import type { UiSshRequest, UiSshResult, UiSshTarget } from "ohbaby-sdk";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { SshApi } from "../../runtime/index.js";
import { ConfirmDialog } from "../shared/ConfirmDialog.js";
import { isBrowseError, remoteCrumbs, sshErrorText } from "./ssh-text.js";
import {
  isSshPrompt,
  type SshPrompt,
  useSshLogin,
  useSshLoginStep,
} from "./use-ssh-login.js";

type Listing = Extract<UiSshResult, { kind: "directory" }>;
type Selection = Extract<UiSshResult, { kind: "selection" }>;

/** A folder the host confirmed, with the operation that keeps it valid. */
export interface RemoteFolderChoice {
  readonly label: string;
  readonly deviceId: string;
  readonly target: UiSshTarget;
  readonly directory: string;
  readonly operationId: string;
  readonly selectionId: string;
}

/**
 * Connects to a device and picks one of its folders. The host's first list is
 * shown as it came; nothing here ever falls back to local folders. Until a
 * folder is chosen, closing gives the operation back to the host.
 */
export function RemoteFolderDialog(props: {
  readonly ssh: SshApi;
  /** The device, or what is known of it before it answers. */
  readonly title: string;
  readonly request: Extract<UiSshRequest, { action: "browse" }>;
  /** Takes over the operation; a rejection keeps the dialog open. */
  readonly onChoose: (choice: RemoteFolderChoice) => Promise<void>;
  /** The login that finished the choice worked, but its password wasn't kept. */
  readonly onPasswordUnsaved: () => void;
  readonly onClose: () => void;
}): ReactElement {
  const { ssh } = props;
  const [listing, setListing] = useState<Listing>();
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string>();
  const [path, setPath] = useState("");
  // Said by the list that followed the login; later lists don't repeat it.
  const [unsaved, setUnsaved] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const ticket = useRef(0);
  const operation = useRef<string>(undefined);
  const show = (next: Listing): void => {
    operation.current = next.operationId;
    setListing(next);
    if (next.passwordSaveFailed) setUnsaved(true);
    setPath("");
    if (listRef.current) listRef.current.scrollTop = 0;
  };
  const login = useSshLogin(
    ssh,
    (result) => {
      if (result.kind === "directory") show(result);
      // The device asked for a login on the way; the host then carried on.
      else if (result.kind === "selection") void hand(result);
    },
    (cause, operationId) => {
      if (!listing || !isBrowseError(cause)) {
        setListing(undefined);
        return false;
      }
      operation.current = operationId;
      setError(sshErrorText(cause));
      return true;
    },
  );
  const step = useSshLoginStep(login);
  const request = useRef(props.request);
  const startRef = useRef(login.start);
  startRef.current = login.start;
  useEffect(() => {
    startRef.current(request.current);
    return (): void => {
      ticket.current += 1;
      if (operation.current !== undefined) ssh.release(operation.current);
      operation.current = undefined;
    };
  }, [ssh]);

  /** A failed folder keeps the list; anything else ended the login. */
  const fail = (cause: unknown): void => {
    setError(sshErrorText(cause));
    if (isBrowseError(cause)) return;
    operation.current = undefined;
    setListing(undefined);
  };
  /** The login owns the operation while its question is open. */
  const pause = (prompt: SshPrompt): void => {
    operation.current = undefined;
    login.ask(prompt);
  };
  const open = async (directory: string): Promise<void> => {
    const operationId = operation.current;
    if (operationId === undefined || loading || choosing) return;
    const current = ++ticket.current;
    setLoading(true);
    setError(undefined);
    try {
      const result = await ssh.request({
        action: "listDirectory",
        operationId,
        directory,
      });
      if (current !== ticket.current) return;
      if (isSshPrompt(result)) pause(result);
      else if (result.kind === "directory") show(result);
    } catch (cause) {
      if (current === ticket.current) fail(cause);
    } finally {
      if (current === ticket.current) setLoading(false);
    }
  };
  const openTyped = (): void => {
    const typed = path.trim();
    if (typed === "" || !listing) return;
    void open(
      typed.startsWith("~/")
        ? `${listing.home.replace(/[\\/]$/u, "")}/${typed.slice(2)}`
        : typed,
    );
  };
  /** From here on the choice owns the operation, unless it is refused. */
  const hand = async (result: Selection): Promise<void> => {
    if (!listing) return;
    const { operationId } = result;
    const current = ++ticket.current;
    operation.current = undefined;
    setChoosing(true);
    // Seen here only if the choice is refused; otherwise the caller says it.
    if (result.passwordSaveFailed) setUnsaved(true);
    try {
      await props.onChoose({
        label: listing.label,
        deviceId: listing.deviceId,
        target: listing.target,
        directory: result.directory,
        operationId,
        selectionId: result.selectionId,
      });
      if (result.passwordSaveFailed) props.onPasswordUnsaved();
    } catch (cause) {
      if (current !== ticket.current) {
        ssh.release(operationId);
        return;
      }
      operation.current = operationId;
      setError(sshErrorText(cause));
    } finally {
      if (current === ticket.current) setChoosing(false);
    }
  };
  const choose = async (): Promise<void> => {
    const operationId = operation.current;
    if (!listing || operationId === undefined || loading || choosing) return;
    const current = ++ticket.current;
    setChoosing(true);
    setError(undefined);
    try {
      const result = await ssh.request({
        action: "confirm",
        operationId,
        directory: listing.directory,
      });
      if (current !== ticket.current) return;
      if (isSshPrompt(result)) pause(result);
      else if (result.kind === "selection") await hand(result);
    } catch (cause) {
      if (current === ticket.current) fail(cause);
    } finally {
      if (current === ticket.current) setChoosing(false);
    }
  };

  const failure =
    error ?? (login.state.status === "failed" ? login.state.message : null);
  // A path still in the field is where the user wants to go, not a choice yet.
  const typed = listing !== undefined && path.trim() !== "";
  const retry = !listing && !step && failure !== null;
  const folders = listing
    ? [...listing.children].sort(
        (a, b) =>
          Number(a.name.startsWith(".")) - Number(b.name.startsWith(".")),
      )
    : [];
  return (
    <ConfirmDialog
      form
      wide
      title={props.title}
      error={failure}
      busy={choosing}
      confirmLabel={
        retry
          ? t("ssh.retry")
          : (step?.confirmLabel ?? (typed ? t("ssh.go") : t("ssh.choose")))
      }
      confirmDisabled={
        retry ? false : step ? step.confirmDisabled : !listing || loading
      }
      onConfirm={() => {
        if (retry) {
          setError(undefined);
          // A password from the form may be what failed; the device asks again.
          const {
            password: _password,
            rememberPassword: _remember,
            ...again
          } = request.current;
          login.start(again);
        } else if (step) step.onConfirm();
        else if (typed) openTyped();
        else void choose();
      }}
      onCancel={props.onClose}
    >
      <div
        className={`ohb-remote-folder${listing && !step ? " is-listing" : ""}`}
      >
        {step?.body}
        {login.state.status === "connecting" && !listing ? (
          <p>{t("ssh.setup")}</p>
        ) : null}
        {listing && !step ? (
          <>
            <nav aria-label={t("ssh.path")} className="ohb-remote-crumbs">
              {remoteCrumbs(listing.directory, listing.home).map(
                (crumb, index) => (
                  <span key={`${String(index)}:${crumb.directory}`}>
                    {index > 0 ? (
                      <ChevronRight aria-hidden="true" size={12} />
                    ) : null}
                    <button
                      type="button"
                      title={crumb.directory}
                      aria-current={
                        crumb.directory === listing.directory
                          ? "location"
                          : undefined
                      }
                      disabled={choosing || loading}
                      onClick={() => void open(crumb.directory)}
                    >
                      {crumb.label}
                    </button>
                  </span>
                ),
              )}
            </nav>
            <div className="ohb-ssh-field">
              <input
                type="text"
                aria-label={t("ssh.goDevice")}
                placeholder={t("ssh.pathHint")}
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                disabled={choosing || loading}
                value={path}
                onChange={(event) => {
                  setPath(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing)
                    return;
                  event.preventDefault();
                  openTyped();
                }}
              />
            </div>
            {folders.length > 0 ? (
              <ul
                ref={listRef}
                className="ohb-remote-list"
                aria-label={t("ssh.folders")}
                aria-busy={loading}
              >
                {folders.map((entry) => (
                  <li key={entry.directory}>
                    <button
                      type="button"
                      title={entry.directory}
                      disabled={choosing || loading}
                      onClick={() => void open(entry.directory)}
                    >
                      <Folder aria-hidden="true" size={15} />
                      <span>{entry.name}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status">{t("ssh.empty")}</p>
            )}
            {unsaved ? <p role="status">{t("ssh.passwordUnsaved")}</p> : null}
            {listing.skipped > 0 ? (
              <p>
                {listing.skipped === 1
                  ? t("ssh.skippedOne")
                  : t("ssh.skipped", { count: listing.skipped })}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}
