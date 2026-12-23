import type { UiSshRequest, UiSshResult } from "ohbaby-sdk";
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SshApi } from "../../runtime/index.js";
import { Spinner } from "../shared/Spinner.js";
import { sshErrorText } from "./ssh-text.js";

export type SshPrompt = Extract<
  UiSshResult,
  { kind: "fingerprint" | "password" }
>;
export type SshLoginResult = Exclude<UiSshResult, SshPrompt>;

export type SshLoginState =
  | { readonly status: "idle" }
  | { readonly status: "connecting" }
  | { readonly status: "prompt"; readonly prompt: SshPrompt }
  | { readonly status: "failed"; readonly message: string };

export interface SshLogin {
  readonly state: SshLoginState;
  /** Starts a login, dropping any earlier one. */
  readonly start: (request: UiSshRequest) => void;
  readonly answer: (reply: { trust: true } | { password: string }) => void;
  /** Asks a question that came up while an operation was already in use. */
  readonly ask: (prompt: SshPrompt) => void;
  /** Stops waiting and tells the host; late answers are ignored. */
  readonly stop: () => void;
}

export function isSshPrompt(result: UiSshResult): result is SshPrompt {
  return result.kind === "fingerprint" || result.kind === "password";
}

/**
 * One login at a time: it runs a request until the host answers with a
 * result, pausing for the fingerprint and password questions in between.
 * `onResult` takes over the operation the result belongs to. `onFailure` may
 * take over an answered question's operation instead of showing the failure.
 */
export function useSshLogin(
  ssh: SshApi,
  onResult: (result: SshLoginResult) => void,
  onFailure?: (error: unknown, operationId: string) => boolean,
): SshLogin {
  const [state, setState] = useState<SshLoginState>({ status: "idle" });
  const run = useRef<{ controller: AbortController; operationId?: string }>(
    undefined,
  );
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;

  const drop = useCallback((): void => {
    const current = run.current;
    run.current = undefined;
    if (!current) return;
    current.controller.abort();
    if (current.operationId !== undefined) ssh.release(current.operationId);
  }, [ssh]);

  const ask = useCallback((prompt: SshPrompt): void => {
    run.current = {
      controller: new AbortController(),
      operationId: prompt.operationId,
    };
    setState({ status: "prompt", prompt });
  }, []);

  const send = useCallback(
    (request: UiSshRequest, operationId?: string): void => {
      const current = { controller: new AbortController(), operationId };
      run.current = current;
      setState({ status: "connecting" });
      ssh.request(request, current.controller.signal).then(
        (result) => {
          if (run.current !== current) {
            if ("operationId" in result) ssh.release(result.operationId);
            return;
          }
          if (isSshPrompt(result)) {
            ask(result);
            return;
          }
          run.current = undefined;
          setState({ status: "idle" });
          onResultRef.current(result);
        },
        (error: unknown) => {
          if (run.current !== current) return;
          run.current = undefined;
          setState(
            operationId !== undefined &&
              onFailureRef.current?.(error, operationId)
              ? { status: "idle" }
              : { status: "failed", message: sshErrorText(error) },
          );
        },
      );
    },
    [ssh, ask],
  );

  useEffect(() => drop, [drop]);

  return useMemo(
    () => ({
      state,
      start: (request): void => {
        drop();
        send(request);
      },
      answer: (reply): void => {
        const operationId = run.current?.operationId;
        if (operationId === undefined) return;
        send({ action: "continue", operationId, ...reply }, operationId);
      },
      ask,
      stop: (): void => {
        drop();
        setState({ status: "idle" });
      },
    }),
    [state, drop, send, ask],
  );
}

/** What a dialog shows and offers while a login waits. */
export interface SshLoginStep {
  readonly body: ReactElement;
  readonly confirmLabel?: string;
  readonly confirmDisabled: boolean;
  readonly onConfirm: () => void;
}

/** The questions of a login; absent when idle or failed. */
export function useSshLoginStep(login: SshLogin): SshLoginStep | undefined {
  const [password, setPassword] = useState("");
  const passwordId = useId();
  const { state } = login;
  // Any answer, cancel or new question leaves no password behind.
  const prompt = state.status === "prompt" ? state.prompt : undefined;
  useEffect(() => {
    setPassword("");
  }, [prompt]);
  if (state.status === "connecting")
    return {
      body: (
        <div className="ohb-ssh-connecting" role="status">
          <Spinner size={13} />
          <span>Connecting…</span>
        </div>
      ),
      confirmDisabled: true,
      onConfirm: () => undefined,
    };
  if (!prompt) return undefined;
  if (prompt.kind === "fingerprint")
    return {
      body: (
        <>
          <p>
            You haven&apos;t connected to this device before. Compare its
            fingerprint with the one shown on the device itself or by whoever
            runs it.
          </p>
          <dl className="ohb-ssh-facts">
            <dt>Host</dt>
            <dd>{prompt.host}</dd>
            <dt>Port</dt>
            <dd>{prompt.port}</dd>
            <dt>Key type</dt>
            <dd>{prompt.keyType}</dd>
            <dt>Fingerprint</dt>
            <dd>
              <code>{prompt.fingerprint}</code>
            </dd>
          </dl>
        </>
      ),
      confirmLabel: "Trust and continue",
      confirmDisabled: false,
      onConfirm: (): void => {
        login.answer({ trust: true });
      },
    };
  const submit = (): void => {
    if (password === "") return;
    login.answer({ password });
    setPassword("");
  };
  return {
    body: (
      <div className="ohb-ssh-field">
        <label htmlFor={passwordId}>
          Password for {prompt.account} on {prompt.host}
        </label>
        <input
          id={passwordId}
          type="password"
          autoComplete="off"
          autoFocus
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <small>Not saved.</small>
      </div>
    ),
    confirmLabel: "Log in",
    confirmDisabled: password === "",
    onConfirm: submit,
  };
}
