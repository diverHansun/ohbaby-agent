import { useI18n } from "../../i18n/index.js";
import { KeyRound, Unplug } from "lucide-react";
import type { UiMessage, UiToolResult } from "ohbaby-sdk";
import {
  createContext,
  type ReactElement,
  type ContextType,
  useCallback,
  useContext,
  useState,
} from "react";
import {
  readSessionValue,
  writeSessionValue,
} from "../composer/draft-storage.js";
import { isCompactionMessage } from "../conversation/message-text.js";

/** The open chat's device; absent for local chats and without SSH rights. */
export const SshAccess = createContext<
  | {
      readonly label: string;
      readonly disconnected: boolean;
      /** The failed call that has been dealt with since. */
      readonly answeredCall?: string;
      readonly resume: () => void;
      readonly login: (callId: string) => void;
    }
  | undefined
>(undefined);

const ANSWERED_KEY = "ohbaby:ssh-answered-calls";

type AnsweredCalls = Readonly<Partial<Record<string, string>>>;

function readAnsweredCalls(): AnsweredCalls {
  const value = readSessionValue(ANSWERED_KEY);
  return typeof value === "object" && value !== null
    ? (value as AnsweredCalls)
    : {};
}

/**
 * Per chat, the failed call that a login or Resume has dealt with since; a
 * newer one asks again. It outlives a reload where the browser allows storage.
 */
export function useAnsweredCalls(): readonly [
  AnsweredCalls,
  (sessionId: string, callId: string) => void,
] {
  const [calls, setCalls] = useState(readAnsweredCalls);
  const answer = useCallback((sessionId: string, callId: string): void => {
    setCalls((current) => ({ ...current, [sessionId]: callId }));
    writeSessionValue(ANSWERED_KEY, {
      ...readAnsweredCalls(),
      [sessionId]: callId,
    });
  }, []);
  return [calls, answer];
}

/** The last call of the current turn that the chat's device kept out. */
export function latestSshFailure(
  messages: readonly UiMessage[],
): UiToolResult | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role === "user" && !isCompactionMessage(message))
      return undefined;
    for (const part of [...message.parts].reverse())
      if (part.type === "tool-result" && part.result.sshCode)
        return part.result;
  }
  return undefined;
}

export function useSshPromptAccess(
  result?: UiToolResult,
): ContextType<typeof SshAccess> {
  const access = useContext(SshAccess);
  if (!access || !result?.sshCode || access.answeredCall === result.callId)
    return undefined;
  return access.disconnected === (result.sshCode === "DISCONNECTED")
    ? access
    : undefined;
}

/**
 * What the user can do about a call that could not reach the device. It goes
 * by the chat's state now, and only opens the way: nothing runs again.
 */
export function SshAccessPrompt(props: {
  readonly result: UiToolResult;
}): ReactElement | null {
  const { t } = useI18n();
  const access = useSshPromptAccess(props.result);
  const { callId, sshCode } = props.result;
  if (!access) return null;
  const Icon = access.disconnected ? Unplug : KeyRound;
  return (
    <div className="ohb-ssh-access" role="status">
      <Icon aria-hidden="true" size={14} />
      <span>
        <strong>{access.label}</strong>
        {" · "}
        {t(
          access.disconnected
            ? "shell.disconnected"
            : sshCode === "PASSWORD_REJECTED"
              ? "ssh.rejected"
              : "ssh.passwordRequired",
        )}
      </span>
      <button
        type="button"
        className="ohb-text-button"
        onClick={() => {
          if (access.disconnected) access.resume();
          else access.login(callId);
        }}
      >
        {t(access.disconnected ? "ssh.resume" : "ssh.login")}
      </button>
    </div>
  );
}
