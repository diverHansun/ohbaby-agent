import chalk, { type ForegroundColorName } from "chalk";
import { Box, Text, useInput } from "ink";
import {
  applySessionChange,
  compareUiPromptQueueOrder,
  listEndedTurns,
  type CoreAPI,
  type UiEventHandler,
  type UiSessionView,
  type UiTurn,
  type UiUnsubscribe,
} from "ohbaby-sdk";
import { randomUUID } from "node:crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { DialogManager } from "../dialogs/manager.js";
import { formatError } from "../format-error.js";
import { useTuiLayout } from "../layout/context.js";
import { wrapAnsi } from "../render/wrap.js";
import {
  isVisibleTranscriptMessage,
  withoutRetriedAttempts,
} from "../store/transcript.js";
import { useTheme } from "../theme/index.js";
import { usePermissionSync } from "../use-permission-sync.js";
import { renderMessageParts } from "./message/message-row.js";
import { TOOL_MARKER_WIDTH } from "./message/parts/tool-marker.js";
import { TURN_ENDING_TEXT } from "./transcript/prompt-completion.js";
import { turnStartedAt, WorkingSpinner } from "./working-spinner.js";
import { Prompt, type PromptProps } from "./prompt/index.js";

/** The side chat's approvals stay out of the main session's list. */
const NO_STORE = { setPermissions: (): void => undefined };

/**
 * `/btw` (frontend design §3.2, side chat 02 Stage 3): the side chat takes
 * the main view's place. It follows its own session view and approvals, so
 * the main session's transcript, recovery and approvals are left alone.
 */
export function SideChatPanel(props: {
  readonly client: CoreAPI;
  readonly subscribeEvents: (handler: UiEventHandler) => UiUnsubscribe;
  readonly sideChatId: string;
  readonly boundaryMessageId: string;
  /** Sent once the panel is ready (`/btw <question>`). */
  readonly firstQuestion?: string;
  /** The main session is waiting for an approval. */
  readonly mainNeedsApproval: boolean;
  /** The main chat's footer facts; a side chat shares its model and folder. */
  readonly footer: Pick<PromptProps, "model" | "workingDirectory">;
  readonly onClose: () => void;
}): ReactElement {
  const { client, sideChatId } = props;
  const theme = useTheme();
  const layout = useTuiLayout();
  const [view, setView] = useState<UiSessionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const permissionSync = usePermissionSync(client, NO_STORE, sideChatId);

  useEffect(() => {
    let current: UiSessionView | null = null;
    let disposed = false;
    const load = (): void => {
      if (!client.getSessionView) {
        setError("This backend cannot show a side chat.");
        return;
      }
      const getView = client.getSessionView.bind(client);
      // The in-process backend seeds a session's view on entry; this does
      // not select it, so the main session stays current.
      void Promise.resolve(client.initializeSession?.(sideChatId))
        .then(() => getView({ sessionId: sideChatId }))
        .then(
          (next) => {
            if (disposed) return;
            current = next;
            setView(next);
          },
          (caught: unknown) => {
            if (!disposed) setError(formatError(caught));
          },
        );
    };
    const unsubscribe = props.subscribeEvents((event) => {
      if (
        event.type !== "session.changed" ||
        event.version.sessionId !== sideChatId
      )
        return;
      const next = current ? applySessionChange(current, event) : undefined;
      // A gap or a new generation: read the whole view again.
      if (!next) {
        load();
        return;
      }
      current = next;
      setView(next);
    });
    load();
    return (): void => {
      disposed = true;
      unsubscribe();
    };
  }, [client, sideChatId, props.subscribeEvents]);

  const submit = (text: string): ReturnType<CoreAPI["submitPromptAccepted"]> =>
    client.submitPromptAccepted(text, {
      clientRequestId: randomUUID(),
      sessionId: sideChatId,
    });
  const asked = useRef(false);
  useEffect(() => {
    if (!view || asked.current || !props.firstQuestion) return;
    asked.current = true;
    void submit(props.firstQuestion).catch((caught: unknown) => {
      setError(formatError(caught));
    });
  }, [view, props.firstQuestion]);

  // Only this side chat's own run: Stop, Steer and Resend never reach the
  // main session.
  const running = view?.runs.find(
    (run) =>
      run.sessionId === sideChatId &&
      (run.status.kind === "running" ||
        run.status.kind === "waiting-for-permission"),
  );
  // A message sent during a turn waits in the queue, as in the main chat;
  // Ctrl+S steers it into the running turn (steer delivery improve-2).
  const queuedPrompts = useMemo(
    () =>
      (view?.prompts ?? [])
        .filter(
          (prompt) =>
            prompt.sessionId === sideChatId &&
            !prompt.clientRequestId.startsWith("copy:") &&
            (prompt.status === "queued" || prompt.status === "retained"),
        )
        .sort(compareUiPromptQueueOrder),
    [view, sideChatId],
  );
  // Steers left in the copied history belong to the main chat.
  const unconsumedSteers = useMemo(() => {
    const messages = view?.session.messages ?? [];
    const boundary = messages.findIndex(
      (message) => message.id === props.boundaryMessageId,
    );
    const inherited = new Set(
      messages.slice(0, boundary + 1).map((message) => message.id),
    );
    return (view?.session.unconsumedSteers ?? []).filter(
      (input) =>
        !inherited.has(input.messageId) && !input.messageId.includes("_-copy_"),
    );
  }, [view, props.boundaryMessageId]);
  const stop = (): void => {
    if (!running) return;
    void client.abortRun(running.id).catch((caught: unknown) => {
      setError(formatError(caught));
    });
  };
  const permissions = permissionSync.state.requests;
  // Ctrl+C stops the side chat's turn; the approval dialog owns the keys
  // while it is open.
  useInput(
    (value, key) => {
      if (value === "\u0003" || (key.ctrl && value === "c")) stop();
    },
    { isActive: running !== undefined && permissions.length === 0 },
  );
  const width = Math.max(1, layout.contentWidth);
  // Only what came after the boundary: the copied history stays hidden.
  const lines = useMemo(() => {
    const messages = view?.session.messages ?? [];
    const boundary = messages.findIndex(
      (message) => message.id === props.boundaryMessageId,
    );
    // An accepted Steer is the session's own deliveryPending message, kept
    // last by the view's order and shown without a time, as in the main chat.
    const shown = withoutRetriedAttempts(
      messages.slice(boundary + 1).filter(isVisibleTranscriptMessage),
    );
    // A turn that stopped short says so under its last message, as in the
    // main chat.
    const endingAfter = new Map<string, UiTurn>();
    if (view) {
      for (const turn of listEndedTurns({
        sessionId: sideChatId,
        runs: view.runs,
        prompts: view.prompts,
        messages,
      })) {
        if (!turn.ending) continue;
        const anchor =
          shown.findLast((message) => message.runId === turn.runId) ??
          shown.find((message) => message.id === turn.prompt?.userMessageId);
        if (anchor) endingAfter.set(anchor.id, turn);
      }
    }
    return shown.flatMap((message) => {
      const parts = renderMessageParts(message, width - 2, theme).flatMap(
        ({ dimColor, marker, text }) => {
          const indent = marker ? TOOL_MARKER_WIDTH : 0;
          return wrapAnsi(
            dimColor ? chalk.dim(text) : text,
            Math.max(1, width - 2 - indent),
            { hyperlinks: true },
          ).map((line, index) =>
            marker
              ? `${index === 0 ? `${paint(marker.color, marker.symbol)} ` : "  "}${line}`
              : line,
          );
        },
      );
      // An undelivered Steer says so above it, as in the main transcript.
      const steerState = unconsumedSteers.find(
        (input) => input.messageId === message.id,
      )?.state;
      const body = parts.every((line) => line.trim() === "")
        ? []
        : message.role === "user"
          ? [
              ...(steerState
                ? [
                    chalk.dim(
                      steerState === "unconfirmed"
                        ? "Processing unconfirmed"
                        : "Not processed",
                    ),
                  ]
                : []),
              ...parts.map(
                (line, index) => `${index === 0 ? "› " : "  "}${line}`,
              ),
            ]
          : parts.map((line) => `  ${line}`);
      const { ending, error } = endingAfter.get(message.id) ?? {};
      const endingText =
        ending === "failed" && error
          ? paint(theme.status.error, `Error: ${error.message}`) +
            (error.statusCode === undefined
              ? ""
              : chalk.dim(` HTTP ${String(error.statusCode)}`))
          : ending && chalk.dim(TURN_ENDING_TEXT[ending]);
      const endingLines = endingText
        ? wrapAnsi(endingText, width - 2).map((line) => `  ${line}`)
        : [];
      if (body.length === 0 && endingLines.length === 0) return [];
      return [...body, ...endingLines, ""];
    });
  }, [
    view,
    unconsumedSteers,
    props.boundaryMessageId,
    width,
    theme,
    sideChatId,
  ]);
  const height = Math.max(3, layout.rows - 10);
  const rule = "─".repeat(width);

  return (
    <Box flexDirection="column">
      <Box justifyContent="space-between" width={width}>
        <Text bold color={theme.status.accent}>
          {running ? "Side chat · Esc to stop" : "Side chat · Esc to close"}
        </Text>
        {props.mainNeedsApproval ? (
          <Text color={theme.status.warning}>
            Main session needs approval · Esc to return
          </Text>
        ) : null}
      </Box>
      <Text color={theme.text.dim}>{rule}</Text>
      {lines.length === 0 && !running ? (
        <Text color={theme.text.dim}>
          No messages yet · Sees this chat up to now. The main chat won’t see
          it.
        </Text>
      ) : (
        <Text>{lines.slice(-height).join("\n")}</Text>
      )}
      <WorkingSpinner
        runtime={running?.status ?? { kind: "idle" }}
        run={running}
        startedAt={turnStartedAt(running, view?.prompts ?? [])}
      />
      {error ? <Text color={theme.status.error}>{error}</Text> : null}
      <Text color={theme.text.dim}>{rule}</Text>
      {permissions.length > 0 ? (
        <DialogManager
          client={client}
          interactions={[]}
          permissions={permissions}
          permissionSync={permissionSync.state}
          onRetryPermissions={permissionSync.retry}
          controllableRun={running !== undefined}
        />
      ) : null}
      <Prompt
        plainText
        activeSessionId={sideChatId}
        activeRunId={running?.id}
        queuedPrompts={queuedPrompts}
        unconsumedSteers={unconsumedSteers}
        catalog={null}
        client={client}
        disabled={permissions.length > 0}
        footerOnly={permissions.length > 0}
        submitPrompt={(text) => submit(text)}
        // While a turn runs, Esc stops it; a second Esc then closes.
        onEscapeEmpty={running ? stop : props.onClose}
        isRuntimeRunning={running !== undefined}
        model={props.footer.model}
        workingDirectory={props.footer.workingDirectory}
      />
    </Box>
  );
}

function paint(value: string, text: string): string {
  return value.startsWith("#")
    ? chalk.hex(value)(text)
    : chalk[value as ForegroundColorName](text);
}
