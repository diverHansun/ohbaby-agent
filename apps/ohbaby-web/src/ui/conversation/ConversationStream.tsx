import { plural, useI18n } from "../../i18n/index.js";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactElement,
} from "react";
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import type {
  UiMessage,
  UiPromptError,
  UiPromptSubmission,
  UiRun,
  UiTurnEnding,
  UiUnconsumedSteer,
  UiWebCommandCatalog,
} from "ohbaby-sdk";
import { listRetriedAttemptIds, promptEnding } from "ohbaby-sdk";
import type { ReactNode } from "react";
import type { ReasoningViewState } from "../../api/daemon/wire.js";
import {
  RunStatusRow,
  TurnError,
  PromptDuration,
  interruptionText,
} from "./ExecutionProgress.js";
import {
  LoaderCircle,
  MessageCircleQuestion,
  Pencil,
  Split,
  Undo2,
} from "lucide-react";
import {
  type EditedPrompt,
  type EditSendResult,
  UserMessageEditor,
} from "./UserMessageEditor.js";
import { skillMarkerName, splitSkillText } from "./skill-text.js";
import { Spinner } from "../shared/Spinner.js";
import { IconButton } from "../shared/IconButton.js";
import { CopyButton } from "../shared/CopyButton.js";
import { SelectionAction } from "./SelectionAction.js";
import { type MessageAction, MessageActions } from "./MessageActions.js";
import { isCompactionMessage, messageBodyText } from "./message-text.js";
import { formatFullMessageTime, formatMessageTime } from "./message-time.js";
import { useDayClock } from "../shared/use-day-clock.js";
import { ChatFilesContext } from "../side-panel/files/use-files-panel.js";
import { ActivityGroupTitle } from "./ActivityGroup.js";
import { projectRunStatus, runStartedAt } from "./run-status.js";
import {
  activityHidden,
  activityRow,
  projectActivityGroups,
  type ActivityGroup,
} from "./activity-groups.js";
import { filterTodoToolMessages } from "./message-parts.js";
import { MessageRow, type RowActivity } from "./MessageRow.js";
import { ImageCards } from "../shared/ImageCards.js";
import {
  latestSshFailure,
  SshAccessPrompt,
  useSshPromptAccess,
} from "../ssh/SshAccessPrompt.js";
import { projectRunProcesses, type RunProcess } from "./run-process.js";
import { isNearBottom, scrollToBottom, scrollsNested } from "./streamScroll.js";

export interface PromptProjectionModel {
  readonly clientRequestId: string;
  readonly createdAt: string;
  readonly error?: string;
  readonly id: string;
  readonly label?: string;
  readonly text: string;
  /** A pending prompt's images by name; the bytes show once it is a message. */
  readonly imageNames?: readonly string[];
}

/** Opencode's quiet retry pause: a failed page retries on a later user scroll. */
const HISTORY_RETRY_COOLDOWN_MS = 2000;

/** A row the user can see: not hidden, and not collapsed by CSS :empty. */
function visibleRowRect(node: HTMLElement): DOMRect | undefined {
  if (node.hidden) return undefined;
  const rect = node.getBoundingClientRect();
  return rect.height > 0 ? rect : undefined;
}

function findRow(
  element: HTMLElement,
  messageId: string,
): HTMLElement | undefined {
  return [...element.querySelectorAll<HTMLElement>("[data-message-id]")].find(
    (node) => node.dataset.messageId === messageId,
  );
}

/** The top-level Markdown blocks of a row, in reading order. */
const readingBlocks = (row: HTMLElement): NodeListOf<HTMLElement> =>
  row.querySelectorAll<HTMLElement>(".ohb-markdown > *");

function clearReadingDetail(position: ConversationReadingPosition): void {
  position.blockIndex = undefined;
  position.blockOffset = undefined;
  position.activityId = undefined;
  position.activityOffset = undefined;
}

/**
 * The group title the reader is at, when no text of the row comes first. An
 * earlier page can move that title to another row, so it is kept by itself.
 */
function readingTitle(row: HTMLElement, top: number): HTMLElement | undefined {
  const first = [
    ...row.querySelectorAll<HTMLElement>(
      ".ohb-markdown > *, [data-activity-title]",
    ),
  ].find((node) => node.getBoundingClientRect().bottom > top);
  return first?.dataset.activityTitle === undefined ? undefined : first;
}

/**
 * The first visible row at the top of the stream, and its offset there. When
 * the reader is partway into a long answer, the block they are reading is
 * kept too, so content above it in the same answer can change height.
 */
function captureReadingRow(
  element: HTMLElement,
  position: ConversationReadingPosition,
): void {
  const top = element.getBoundingClientRect().top;
  clearReadingDetail(position);
  for (const node of element.querySelectorAll<HTMLElement>(
    "[data-message-id]",
  )) {
    const rect = visibleRowRect(node);
    if (rect && rect.bottom > top) {
      position.messageId = node.dataset.messageId;
      position.offset = rect.top - top;
      const title = readingTitle(node, top);
      if (title) {
        position.activityId = title.dataset.activityTitle;
        position.activityOffset = title.getBoundingClientRect().top - top;
      } else if (rect.top < top) {
        const blocks = [...readingBlocks(node)];
        const index = blocks.findIndex(
          (block) => block.getBoundingClientRect().bottom > top,
        );
        if (index >= 0) {
          position.blockIndex = index;
          position.blockOffset =
            blocks[index].getBoundingClientRect().top - top;
        }
      }
      return;
    }
  }
  position.messageId = undefined;
  position.offset = undefined;
}

/**
 * Moves the reading row back to where the user last saw it, aligning the
 * block they were reading when it is still there and the row otherwise.
 */
function restoreReadingRow(
  element: HTMLElement,
  position: ConversationReadingPosition,
  findTitle: (position: ConversationReadingPosition) => HTMLElement | null,
): void {
  if (!position.messageId) return;
  const title = findTitle(position);
  if (title) {
    element.scrollTop +=
      title.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      (position.activityOffset ?? Math.max(0, position.offset ?? 0));
    return;
  }
  const row = findRow(element, position.messageId);
  const rect = row ? visibleRowRect(row) : undefined;
  if (!row || !rect) return;
  const block =
    position.blockIndex === undefined
      ? undefined
      : readingBlocks(row).item(position.blockIndex);
  const targetTop = block ? block.getBoundingClientRect().top : rect.top;
  const offset = block ? position.blockOffset : position.offset;
  element.scrollTop +=
    targetTop - element.getBoundingClientRect().top - (offset ?? 0);
}

/** The messages the transcript shows. */
export function visibleConversationMessages(
  messages: readonly UiMessage[],
): readonly UiMessage[] {
  // A step retry replaced these answers and the model no longer sees them.
  const retriedIds = listRetriedAttemptIds(messages);
  return filterTodoToolMessages(
    messages.filter(
      (message) =>
        !retriedIds.has(message.id) &&
        message.runtimeInputKind !== "subagent-status" &&
        message.runtimeInputKind !== "subagent-result" &&
        // Task results are for the agent only (background tasks README D6).
        message.runtimeInputKind !== "background-task-result",
    ),
  );
}

export interface ConversationReadingPosition {
  top: number;
  sticky: boolean;
  messageId?: string;
  offset?: number;
  /** The top-level Markdown block being read inside `messageId`. */
  blockIndex?: number;
  blockOffset?: number;
  /** The title of the group of tool calls being read, by its first tool. */
  activityId?: string;
  activityOffset?: number;
}

export function ConversationStream(props: {
  readonly resultSources?: readonly {
    readonly runId: string;
    readonly executionId: string;
    readonly label: string;
    readonly onOpen?: () => void;
  }[];
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly preserveMessageOrder?: boolean;
  readonly readingPosition?: ConversationReadingPosition;
  readonly anchorMessageId?: string;
  readonly anchorToken?: string;
  readonly onNearEnd?: () => void;
  readonly historyState: "loading" | "ready" | "error";
  readonly historyHasMore: boolean;
  readonly historyStale: boolean;
  /**
   * Loads one earlier page. Resolves true only when the cursor moved or no
   * earlier page remains; only then does the stream check for another page.
   */
  readonly onLoadHistory: () => Promise<boolean>;
  readonly promptRows: readonly PromptProjectionModel[];
  readonly startupThinkingAt?: string;
  readonly messages: readonly UiMessage[];
  readonly sessionId: string | null;
  readonly prompts: readonly UiPromptSubmission[];
  /** This session's main runs; each ended run with messages is one turn. */
  readonly runs?: readonly UiRun[];
  readonly activeRun: UiRun | undefined;
  readonly isRunning: boolean;
  readonly reasoningByMessageId: Readonly<
    Partial<Record<string, ReasoningViewState>>
  >;
  readonly commandNotices: ReactNode;
  readonly compacting?: boolean;
  readonly compactNotice?: string;
  /** Changes when the user sends a prompt; following resumes even after reading up. */
  readonly followToken?: number;
  /**
   * A side chat panel: its messages keep only Copy, and selected text offers
   * nothing. Edit and fork must respect this switch (side chat 00 P18).
   */
  readonly variant?: "side-chat";
  /** Main chat only: selected message text can be quoted into a side chat. */
  readonly onAskInSideChat?: (selection: string) => void;
  /**
   * Main chat only: forks from a turn's final answer (fork 02 Stage 2 step 1).
   * The button shows wherever Copy shows on an answer.
   */
  readonly onFork?: (runId: string) => Promise<unknown>;
  /**
   * Main chat only: user messages can be edited in place and sent again
   * (undo 02 Stage 2). Absent in side chats and subagent conversations.
   */
  readonly edit?: {
    /** Why editing is off for now, e.g. "Compacting…". */
    readonly unavailable?: string;
    /** What a Send does to the session's current state, after the fixed hints. */
    readonly stateHints: readonly string[];
    /** The editor closes only when this resolves as sent. */
    readonly send: (
      promptId: string,
      input: EditedPrompt,
      signal: AbortSignal,
    ) => Promise<EditSendResult>;
    /** The command catalog, for the editor's skill palette. */
    readonly listCommands?: () => Promise<UiWebCommandCatalog>;
    readonly commandCatalogVersion?: string | null;
  };
  /**
   * Main chat only: the one-step Undo of a rewind that also restored files
   * (rewind files 02 Stage 3 step 5). It sits after Copy and Fork on the
   * replacement answer, else on that turn's end row, else at the bottom.
   */
  readonly undoRevert?: {
    /** The replacement turn, when the edit was sent again. */
    readonly runId?: string;
    /** A later turn runs, or the Undo is under way. */
    readonly disabled: boolean;
    readonly busy: boolean;
    readonly onUndo: () => void;
  };
}): ReactElement {
  const { t } = useI18n();
  const streamRef = useRef<HTMLDivElement | null>(null);
  const streamInnerRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const scheduledScrollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestPendingRef = useRef(false);
  const requestEndedAtRef = useRef(0);
  // One clock for every message time in the stream; it moves at midnight.
  const today = useDayClock();
  const localReading = useRef<{
    sessionId: string | null;
    position: ConversationReadingPosition;
  }>({
    sessionId: props.sessionId,
    position: { top: 0, sticky: true },
  });
  if (localReading.current.sessionId !== props.sessionId) {
    localReading.current = {
      sessionId: props.sessionId,
      position: { top: 0, sticky: true },
    };
  }
  const readingPosition =
    props.readingPosition ?? localReading.current.position;
  // Listeners and request callbacks read the latest props, not their closure's.
  const latest = useRef({ props, readingPosition });
  useLayoutEffect(() => {
    latest.current = { props, readingPosition };
  });
  const messages = props.messages;
  const visibleMessages = visibleConversationMessages(messages);
  const sshFailure = latestSshFailure(visibleMessages);
  const sshAccess = useSshPromptAccess(sshFailure);
  const timelineItems = [
    ...visibleMessages.map((message, index) => ({
      createdAt: message.createdAt,
      index,
      kind: "message" as const,
      message,
    })),
    ...props.promptRows.map((row, index) => ({
      createdAt: row.createdAt,
      index,
      kind: "prompt" as const,
      row,
    })),
  ].sort((left, right) => {
    if (props.preserveMessageOrder) return 0;
    const pendingOrder =
      Number(left.kind === "message" && left.message.deliveryPending === true) -
      Number(
        right.kind === "message" && right.message.deliveryPending === true,
      );
    if (pendingOrder !== 0) return pendingOrder;
    const createdAtOrder = left.createdAt.localeCompare(right.createdAt);
    if (createdAtOrder !== 0) return createdAtOrder;
    if (left.kind !== right.kind) return left.kind === "message" ? -1 : 1;
    return left.index - right.index;
  });
  const idPrefix = useId();
  const [expandedRuns, setExpandedRuns] = useState<
    Readonly<Partial<Record<string, boolean>>>
  >({});
  const runKey = (process: RunProcess): string =>
    JSON.stringify([props.sessionId, process.runId]);
  const messageDomId = (id: string): string =>
    `${idPrefix}-${encodeURIComponent(props.sessionId ?? "")}-${encodeURIComponent(id)}`;
  const processes = projectRunProcesses(
    timelineItems.flatMap((item) =>
      item.kind === "message" ? [item.message] : [],
    ),
    props.prompts,
    props.sessionId,
    props.reasoningByMessageId,
    props.runs,
    messages,
  );
  const beforeAnswer = new Map<string, RunProcess[]>();
  const beforeProcess = new Map<string, RunProcess[]>();
  const terminalAfter = new Map<string, RunProcess[]>();
  const processOwners = new Map<string, RunProcess>();
  // Why a turn failed or was cut off closes it, after its last message.
  const errorAfter = new Map<string, RunProcess[]>();
  let previousAnchor: string | undefined;
  const leadingProcesses: RunProcess[] = [];
  for (const process of processes) {
    // A turn that failed before writing anything follows the turn before it.
    const anchor = process.answerId ?? process.afterId ?? previousAnchor;
    if (anchor) previousAnchor = anchor;
    else leadingProcesses.push(process);
    if (anchor) {
      // A turn that stopped short says so where its text breaks off.
      const map =
        process.answerId &&
        (process.timing.status ?? "succeeded") === "succeeded"
          ? beforeAnswer
          : terminalAfter;
      map.set(anchor, [...(map.get(anchor) ?? []), process]);
    }
    if (process.error && anchor)
      errorAfter.set(anchor, [...(errorAfter.get(anchor) ?? []), process]);
    if (process.foldable) {
      const start = process.processIds.at(0) ?? process.answerId;
      if (start)
        beforeProcess.set(start, [
          ...(beforeProcess.get(start) ?? []),
          process,
        ]);
      for (const id of process.processIds) processOwners.set(id, process);
    }
  }
  const [openTools, setOpenTools] = useState<ReadonlySet<string>>(new Set());
  const activity = projectActivityGroups({
    activeRunId: props.isRunning ? props.activeRun?.id : undefined,
    messages: timelineItems.flatMap((item) =>
      item.kind === "message" ? [item.message] : [],
    ),
    reasoning: props.reasoningByMessageId,
  });
  // Any opened member keeps its group open, so a group that grows at either
  // end, or forms around a card being read, stays as the reader left it.
  const isGroupOpen = (group: ActivityGroup): boolean =>
    group.tools.some((tool) => openTools.has(tool.key));
  const groupTitleId = (group: ActivityGroup): string =>
    `${messageDomId(group.id)}-activity`;
  const findGroupTitle = (key: string | undefined): HTMLElement | null => {
    const group = key === undefined ? undefined : activity.groupOf.get(key);
    return group ? document.getElementById(groupTitleId(group)) : null;
  };
  /** The title to read from: the one kept, or the one a hidden row folded into. */
  const findReadingTitle = (
    position: ConversationReadingPosition,
  ): HTMLElement | null => {
    const id = position.messageId;
    if (position.activityId !== undefined || id === undefined)
      return findGroupTitle(position.activityId);
    return activityRow(activity, isGroupOpen, id).empty
      ? findGroupTitle(
          activity.rows.get(id)?.find((key) => key !== null) ?? undefined,
        )
      : null;
  };
  const readingTitleRef = useRef(findReadingTitle);
  useLayoutEffect(() => {
    readingTitleRef.current = findReadingTitle;
  });
  const setToolsOpen = (keys: readonly string[], open: boolean): void => {
    setOpenTools((current) => {
      const next = new Set(current);
      for (const key of keys) {
        if (open) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };
  // A prompt that failed before its turn could form still answers under its message.
  const turnRunIds = new Set(processes.map((process) => process.runId));
  const promptErrorAfter = new Map<
    string,
    { readonly ending: UiTurnEnding; readonly error: UiPromptError }
  >();
  for (const prompt of props.prompts) {
    if (
      prompt.sessionId !== props.sessionId ||
      prompt.error === undefined ||
      (prompt.runId !== undefined && turnRunIds.has(prompt.runId))
    )
      continue;
    const ending = promptEnding(
      prompt,
      props.prompts,
      props.runs?.find((run) => run.id === prompt.runId)?.terminalReason,
    );
    if (ending === "failed" || ending === "interrupted")
      promptErrorAfter.set(prompt.userMessageId, {
        ending,
        error: prompt.error,
      });
  }
  // A failure is announced once, and only for a turn seen running here;
  // failures already in the history when it loads stay quiet.
  const latestFailure = processes.filter((process) => process.error).at(-1);
  const failedRunId = latestFailure?.runId;
  const failureMessage =
    latestFailure?.error &&
    (interruptionText(latestFailure.error) ?? latestFailure.error.message);
  const activeRunId = props.isRunning ? props.activeRun?.id : undefined;
  const watchedRunId = useRef<string | undefined>(undefined);
  const [failureAnnouncement, setFailureAnnouncement] = useState("");
  useEffect(() => {
    if (activeRunId !== undefined) watchedRunId.current = activeRunId;
  }, [activeRunId]);
  useEffect(() => {
    if (failedRunId === undefined || failedRunId !== watchedRunId.current)
      return;
    watchedRunId.current = undefined;
    setFailureAnnouncement(failureMessage ?? "");
  }, [failedRunId, failureMessage]);
  // Copy sits on user messages and on each turn's final answer only, the
  // message the folded view shows (copy topic 02 §2.2). The newest finished
  // turn's answer keeps its row visible, as in Claude; none does while a turn
  // runs or when the newest turn ended without an answer.
  const answerRuns = new Map(
    processes.flatMap((process) =>
      process.answerId ? [[process.answerId, process] as const] : [],
    ),
  );
  const [forkingRunId, setForkingRunId] = useState<string | null>(null);
  const onFork = props.variant === "side-chat" ? undefined : props.onFork;
  const forkAction = (runId: string): MessageAction => ({
    key: "fork",
    node: (
      <IconButton
        label={t("conversation.fork")}
        // Two lines in the native tooltip: the name, then what it does.
        title={t("conversation.forkHint")}
        // The fork arrow points right; it breathes rather than spins.
        className={forkingRunId === runId ? "is-pulsing" : undefined}
        aria-busy={forkingRunId === runId}
        disabled={forkingRunId !== null}
        onClick={() => {
          setForkingRunId(runId);
          void onFork?.(runId).finally(() => {
            setForkingRunId(null);
          });
        }}
      >
        {forkingRunId === runId ? (
          <LoaderCircle aria-hidden="true" size={14} />
        ) : (
          <Split aria-hidden="true" className="ohb-fork-icon" size={14} />
        )}
      </IconButton>
    ),
  });
  const latestAnswerId = props.isRunning
    ? undefined
    : processes.at(-1)?.answerId;
  const undoRevert =
    props.variant === "side-chat" ? undefined : props.undoRevert;
  // One place only: the answer's row, the turn's end row, or the bottom.
  const undoProcess = undoRevert?.runId
    ? processes.find((process) => process.runId === undoRevert.runId)
    : undefined;
  const undoAnswerId = undoProcess?.answerId;
  const undoAfterId = undoAnswerId ? undefined : undoProcess?.afterId;
  const undoAction = (): MessageAction => ({
    key: "undo-revert",
    node: (
      <IconButton
        label={t("conversation.undoRevert")}
        className={undoRevert?.busy ? "is-pulsing" : undefined}
        aria-busy={undoRevert?.busy}
        disabled={undoRevert?.disabled}
        onClick={undoRevert?.onUndo}
      >
        {undoRevert?.busy ? (
          <LoaderCircle aria-hidden="true" size={14} />
        ) : (
          <Undo2 aria-hidden="true" size={14} />
        )}
      </IconButton>
    ),
  });
  const undoRow = (): ReactNode => (
    <div className="ohb-message ohb-message-assistant">
      <MessageActions persistent actions={[undoAction()]} />
    </div>
  );
  const edit = props.variant === "side-chat" ? undefined : props.edit;
  // One bubble at a time; the state is gone on reload by design.
  const [editingId, setEditingId] = useState<string | null>(null);
  // Rewinding to before a compaction is refused by the backend
  // (session-rewind.ts REWIND_BEFORE_COMPACTION), so those prompts hide Edit.
  let lastCompaction = visibleMessages.length - 1;
  while (
    lastCompaction >= 0 &&
    !isCompactionMessage(visibleMessages[lastCompaction])
  )
    lastCompaction -= 1;
  const beforeCompaction = new Set(
    visibleMessages.slice(0, Math.max(0, lastCompaction)).map(({ id }) => id),
  );
  const editablePrompt = (
    message: UiMessage,
  ): UiPromptSubmission | undefined =>
    edit &&
    message.role === "user" &&
    message.runtimeInputKind === undefined &&
    !isCompactionMessage(message) &&
    !beforeCompaction.has(message.id)
      ? props.prompts.find(
          (prompt) =>
            prompt.userMessageId === message.id && prompt.status !== "steered",
        )
      : undefined;
  // The editor opens on the token and the request, split as the bubble is.
  const editorSeed = (
    message: UiMessage,
  ): { initialSkill: string | null; initialText: string } => {
    const split = splitSkillText(
      editablePrompt(message)?.text ?? messageBodyText(message),
      skillMarkerName(
        message.parts.find((part) => part.type === "text")?.metadata,
      ),
    );
    return { initialSkill: split.skill, initialText: split.text };
  };
  const editHints = (message: UiMessage): readonly string[] => {
    // A user message may carry no run id; its prompt names the turn.
    const ownRun = message.runId ?? editablePrompt(message)?.runId;
    const index = visibleMessages.indexOf(message);
    const later = new Set(
      visibleMessages
        .slice(index + 1)
        .flatMap((item) =>
          item.runId && item.runId !== ownRun ? [item.runId] : [],
        ),
    ).size;
    return [
      ...(later > 0
        ? [t(`conversation.later.${plural(later)}`, { count: later })]
        : []),
      ...(edit?.stateHints ?? []),
    ];
  };
  const messageActions = (message: UiMessage): ReactNode => {
    const copyable =
      (message.role === "user" && !isCompactionMessage(message)) ||
      answerRuns.has(message.id);
    if (!copyable) return null;
    const hasText = messageBodyText(message) !== "";
    const canEdit = editablePrompt(message) !== undefined;
    if (!hasText && !canEdit) return null;
    const answerRun = answerRuns.get(message.id);
    const forkRunId = answerRun?.runId;
    const hasUndo = undoRevert !== undefined && message.id === undoAnswerId;
    // A user message shows when it was sent; an answer, when its turn ended.
    // The turn's end is stored, so it reads the same after a reload; a
    // recovered turn's end is only when recovery ran, so it keeps createdAt.
    const at =
      answerRun && !answerRun.timing.recovered
        ? answerRun.timing.endedAt
        : message.createdAt;
    const time = message.deliveryPending ? "" : formatMessageTime(at, today);
    const timeAction: readonly MessageAction[] = time
      ? [
          {
            key: "time",
            node: (
              <time
                className="ohb-message-time"
                dateTime={at}
                title={formatFullMessageTime(at)}
              >
                {time}
              </time>
            ),
          },
        ]
      : [];
    return (
      <MessageActions
        persistent={message.id === latestAnswerId || hasUndo}
        actions={[
          // Users' rows sit at the right, answers' at the left: the time takes
          // the outer end either way, with the buttons next to the message.
          ...(message.role === "user" ? timeAction : []),
          ...(hasText
            ? [
                {
                  key: "copy",
                  node: (
                    <CopyButton
                      label={
                        message.role === "user"
                          ? t("conversation.copyMessage")
                          : t("conversation.copyAnswer")
                      }
                      text={() => messageBodyText(message)}
                    />
                  ),
                },
              ]
            : []),
          ...(onFork && forkRunId !== undefined ? [forkAction(forkRunId)] : []),
          ...(hasUndo ? [undoAction()] : []),
          ...(canEdit
            ? [
                {
                  key: "edit",
                  node: (
                    <IconButton
                      label={t("common.edit")}
                      title={edit?.unavailable ?? t("common.edit")}
                      disabled={edit?.unavailable !== undefined}
                      onClick={() => {
                        setEditingId(message.id);
                      }}
                    >
                      <Pencil aria-hidden="true" size={14} />
                    </IconButton>
                  ),
                },
              ]
            : []),
          ...(message.role === "user" ? [] : timeAction),
        ]}
      />
    );
  };
  const isOpen = (process: RunProcess): boolean =>
    !process.foldable || expandedRuns[runKey(process)] === true;
  const hiddenIds = new Set(
    [...processOwners]
      .filter(([, process]) => !isOpen(process))
      .map(([id]) => id),
  );
  const collapsedProcesses = processes.filter(
    (process) => process.foldable && !isOpen(process),
  );
  const hiddenSignature = JSON.stringify(collapsedProcesses.map(runKey));
  const previouslyCollapsed = useRef(new Set<string>());
  const focusedProcessElement = useRef<HTMLElement | null>(null);
  const handledAnchor = useRef<string | undefined>(undefined);
  const toggleAnchor = useRef<{ id: string; offset: number } | null>(null);
  const renderPromptError = (messageId: string): ReactNode => {
    const problem = promptErrorAfter.get(messageId);
    return problem ? <TurnError {...problem} /> : null;
  };
  const renderTurnError = (process: RunProcess): ReactNode =>
    // The end line already has the app's own words for a cut-off turn.
    process.error && !interruptionText(process.error) ? (
      <TurnError
        key={`error:${process.runId}`}
        ending={process.ending}
        error={process.error}
        relatedSubagents={props.resultSources?.filter(
          (source) => source.runId === process.runId,
        )}
      />
    ) : null;
  /** Keeps a disclosure where it is on screen while its content toggles. */
  const holdControl = (id: string): void => {
    const stream = streamRef.current;
    const control = document.getElementById(id);
    if (stream && control) {
      toggleAnchor.current = {
        id,
        offset:
          control.getBoundingClientRect().top -
          stream.getBoundingClientRect().top,
      };
    }
    // Manual disclosure is a reading action, not new output to follow.
    stickToBottomRef.current = false;
    readingPosition.sticky = false;
    readingPosition.messageId = undefined;
    clearReadingDetail(readingPosition);
  };
  const rowActivity: RowActivity = {
    placement: (key) => {
      const group = activity.groupOf.get(key);
      return {
        className: group ? " ohb-activity-member" : "",
        hidden: activityHidden(activity, isGroupOpen, key),
        memberKey: key,
        sshPromptCallId: sshAccess ? sshFailure?.callId : undefined,
        onOpenChange: group
          ? undefined
          : (open): void => {
              setToolsOpen([key], open);
            },
      };
    },
    title: (key) => {
      const group = activity.groupOf.get(key);
      if (group?.lead !== key) return null;
      const open = isGroupOpen(group);
      return (
        <ActivityGroupTitle
          group={group}
          id={groupTitleId(group)}
          open={open}
          onToggle={() => {
            holdControl(groupTitleId(group));
            setToolsOpen(
              group.tools.map((tool) => tool.key),
              !open,
            );
          }}
        />
      );
    },
  };
  const renderDuration = (process: RunProcess): ReactNode => {
    const answer = visibleMessages.find(
      (message) => message.id === process.answerId,
    );
    const reasoningPrefix = answer
      ? `${messageDomId(answer.id)}-reasoning`
      : "";
    const controls = [
      ...process.processIds.map(messageDomId),
      ...(answer?.parts.flatMap((part, index) =>
        part.type === "reasoning"
          ? [`${reasoningPrefix}-${String(index)}`]
          : [],
      ) ?? []),
      ...(answer && props.reasoningByMessageId[answer.id]
        ? [`${reasoningPrefix}-live`]
        : []),
    ];
    return (
      <PromptDuration
        key={process.runId}
        timing={process.timing}
        ending={process.ending}
        disclosure={
          process.foldable
            ? {
                open: isOpen(process),
                controls: controls.join(" "),
                id: `${messageDomId(`run:${process.runId}`)}-disclosure`,
                onToggle: (): void => {
                  holdControl(
                    `${messageDomId(`run:${process.runId}`)}-disclosure`,
                  );
                  setExpandedRuns((current) => ({
                    ...current,
                    [runKey(process)]: current[runKey(process)] !== true,
                  }));
                },
              }
            : undefined
        }
      />
    );
  };
  /**
   * How the turns anchored to a message ended and why. Under an answer that
   * breaks off it belongs to the text, above the message's actions.
   */
  const turnEnd = (id: string, inAnswer: boolean): ReactNode[] => {
    const here = (process: RunProcess): boolean =>
      (process.answerId === id) === inAnswer;
    return [
      ...(terminalAfter.get(id) ?? []).filter(here).map(renderDuration),
      ...(errorAfter.get(id) ?? []).filter(here).map(renderTurnError),
    ];
  };
  /** Everything in the row is folded away and nothing else hangs under it. */
  const isEmptyRow = (id: string): boolean =>
    activityRow(activity, isGroupOpen, id).empty &&
    !terminalAfter.has(id) &&
    !errorAfter.has(id) &&
    !promptErrorAfter.has(id) &&
    !(undoRevert && undoAfterId === id);
  const activeSessionId = props.sessionId ?? null;
  const lastMessage = visibleMessages.at(-1);
  const messagesSignature = [
    visibleMessages.length,
    lastMessage?.id ?? "",
    lastMessage?.parts.length ?? 0,
    lastMessage?.parts
      .map((part) =>
        part.type === "text" || part.type === "reasoning"
          ? `${part.type}:${String(part.text.length)}`
          : part.type,
      )
      .join(",") ?? "",
  ].join(":");

  const scheduleStickScroll = useCallback(() => {
    if (!stickToBottomRef.current) {
      return;
    }
    // Restarting the timer for each update would starve it on a fast stream.
    scheduledScrollRef.current ??= globalThis.setTimeout(() => {
      scheduledScrollRef.current = null;
      if (!stickToBottomRef.current) {
        return;
      }
      const element = streamRef.current;
      if (element) {
        scrollToBottom(element);
        latest.current.readingPosition.top = element.scrollTop;
      }
    }, 0);
  }, []);

  useLayoutEffect(() => {
    toggleAnchor.current = null;
    stickToBottomRef.current = readingPosition.sticky;
    if (streamRef.current) {
      streamRef.current.scrollTop = readingPosition.top;
      // The browser may clamp it; the difference is not a user scroll.
      readingPosition.top = streamRef.current.scrollTop;
    }
    scheduleStickScroll();
  }, [activeSessionId, scheduleStickScroll]);

  // Sending is a request to see the new prompt, like Claude and Codex: it
  // re-arms following that an upward scroll or a manual disclosure turned off.
  useLayoutEffect(() => {
    if (!props.followToken) return;
    toggleAnchor.current = null;
    stickToBottomRef.current = true;
    readingPosition.sticky = true;
    scheduleStickScroll();
  }, [props.followToken, readingPosition, scheduleStickScroll]);

  useLayoutEffect(() => {
    if (!props.anchorMessageId) return;
    const requestKey = JSON.stringify([
      activeSessionId,
      props.anchorMessageId,
      props.anchorToken,
    ]);
    if (handledAnchor.current === requestKey) return;
    const owner = processOwners.get(props.anchorMessageId);
    if (owner && !isOpen(owner)) {
      setExpandedRuns((current) => ({ ...current, [runKey(owner)]: true }));
      return;
    }
    const element = streamRef.current;
    const target = [
      ...(element?.querySelectorAll<HTMLElement>("[data-message-id]") ?? []),
    ].find((node) => node.dataset.messageId === props.anchorMessageId);
    if (element && target) {
      handledAnchor.current = requestKey;
      stickToBottomRef.current = false;
      element.scrollTop +=
        target.getBoundingClientRect().top -
        element.getBoundingClientRect().top -
        12;
      // Explicit delegation anchors take precedence over the near-bottom heuristic.
      readingPosition.top = element.scrollTop;
      readingPosition.sticky = stickToBottomRef.current;
      readingPosition.messageId = props.anchorMessageId;
      readingPosition.offset = 12;
      clearReadingDetail(readingPosition);
    }
  }, [
    props.anchorMessageId,
    props.anchorToken,
    activeSessionId,
    hiddenSignature,
  ]);

  useLayoutEffect(() => {
    const element = streamRef.current;
    if (!element) return;
    const position = readingPosition;
    const manualAnchor = toggleAnchor.current;
    if (manualAnchor) {
      const control = document.getElementById(manualAnchor.id);
      if (control) {
        element.scrollTop +=
          control.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          manualAnchor.offset;
      }
      position.top = element.scrollTop;
      toggleAnchor.current = null;
    }
    const focused = focusedProcessElement.current;
    const hiddenFocus = focused?.closest<HTMLElement>("[hidden]");
    // A title moves to an earlier row when the page above extends its group.
    if (focused && !focused.isConnected) {
      focusedProcessElement.current = null;
      findGroupTitle(focused.dataset.activityTitle)?.focus({
        preventScroll: true,
      });
    }
    if (hiddenFocus) {
      const row = hiddenFocus.closest<HTMLElement>("[data-message-id]");
      const owner =
        processOwners.get(row?.dataset.messageId ?? "") ??
        processes.find(
          (process) =>
            process.answerId === row?.dataset.messageId && process.foldable,
        );
      const control =
        owner && !isOpen(owner)
          ? document.getElementById(
              `${messageDomId(`run:${owner.runId}`)}-disclosure`,
            )
          : findGroupTitle(
              focused?.closest<HTMLElement>("[data-activity-member]")?.dataset
                .activityMember,
            );
      focusedProcessElement.current = null;
      control?.focus({ preventScroll: true });
    }
    const readingOwner = position.messageId
      ? (processOwners.get(position.messageId) ??
        collapsedProcesses.find(
          (process) => process.answerId === position.messageId,
        ))
      : undefined;
    if (
      readingOwner &&
      !isOpen(readingOwner) &&
      !previouslyCollapsed.current.has(runKey(readingOwner)) &&
      !stickToBottomRef.current
    ) {
      const owner = readingOwner;
      const control = document.getElementById(
        `${messageDomId(`run:${owner.runId}`)}-disclosure`,
      );
      const answer = owner.answerId
        ? document.getElementById(messageDomId(owner.answerId))
        : null;
      if (control && answer) {
        element.scrollTop +=
          control.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          Math.max(0, position.offset ?? 0);
        position.messageId = owner.answerId;
        position.offset =
          answer.getBoundingClientRect().top -
          element.getBoundingClientRect().top;
        clearReadingDetail(position);
        position.top = element.scrollTop;
      }
    }
    previouslyCollapsed.current = new Set(collapsedProcesses.map(runKey));
  });

  useLayoutEffect(() => {
    scheduleStickScroll();
  }, [
    messagesSignature,
    hiddenSignature,
    props.promptRows.map((row) => `${row.id}:${row.label ?? ""}`).join(","),
    props.startupThinkingAt,
    props.isRunning,
    props.compacting,
    props.compactNotice,
    scheduleStickScroll,
  ]);

  // Earlier pages land above the reading row: put it back before paint. The
  // row is the one from the user's latest scroll, not from the request start.
  useLayoutEffect(() => {
    const element = streamRef.current;
    if (element && !stickToBottomRef.current) {
      restoreReadingRow(element, readingPosition, readingTitleRef.current);
      readingPosition.top = element.scrollTop;
    }
  }, [messagesSignature]);

  /** Loads an earlier page near the top; see 02 §2.5 for the rules. */
  const maybeLoadEarlier = useCallback(
    (element: HTMLElement, userInput: boolean): void => {
      const { props: current, readingPosition: position } = latest.current;
      if (!(current.historyHasMore || current.historyStale)) return;
      if (requestPendingRef.current || current.historyState === "loading")
        return;
      if (
        current.historyState === "error" &&
        (!userInput ||
          Date.now() - requestEndedAtRef.current < HISTORY_RETRY_COOLDOWN_MS)
      )
        return;
      const near = stickToBottomRef.current
        ? element.scrollHeight <= element.clientHeight + 1
        : element.scrollTop <= element.clientHeight;
      if (!near) return;
      // The new page lands above: pin a row the user can actually see now.
      if (!stickToBottomRef.current) {
        const row = position.messageId
          ? findRow(element, position.messageId)
          : undefined;
        if (!row || !visibleRowRect(row)) captureReadingRow(element, position);
      }
      requestPendingRef.current = true;
      void current
        .onLoadHistory()
        .catch(() => false)
        .then((advanced) => {
          requestPendingRef.current = false;
          requestEndedAtRef.current = Date.now();
          // No progress: stop and wait for the user or new messages.
          if (!advanced) return;
          requestAnimationFrame(() => {
            const stream = streamRef.current;
            if (stream) maybeLoadEarlier(stream, false);
          });
        });
    },
    [],
  );

  useEffect(() => {
    const element = streamRef.current;
    if (element) maybeLoadEarlier(element, false);
  }, [
    messagesSignature,
    props.historyHasMore,
    props.historyStale,
    maybeLoadEarlier,
  ]);

  useEffect(() => {
    const element = streamRef.current;
    if (!element) {
      return;
    }
    let userScroll = false;
    let lastTop = element.scrollTop;
    let touchY: number | undefined;
    const markUserScroll = (): void => {
      userScroll = true;
    };
    // Leaving the bottom must win at once: waiting for the scroll event lets a
    // streaming update snap back first and cancel the user's smooth scroll.
    const leaveBottom = (): void => {
      if (element.scrollHeight <= element.clientHeight) return;
      userScroll = true;
      if (!stickToBottomRef.current) return;
      stickToBottomRef.current = false;
      readingPosition.sticky = false;
      if (scheduledScrollRef.current !== null) {
        globalThis.clearTimeout(scheduledScrollRef.current);
        scheduledScrollRef.current = null;
      }
    };
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0 && !scrollsNested(event.target, element)) {
        leaveBottom();
        maybeLoadEarlier(element, true);
      } else {
        markUserScroll();
      }
    };
    const onTouchStart = (event: TouchEvent): void => {
      touchY = event.touches.item(0)?.clientY;
    };
    const onTouchMove = (event: TouchEvent): void => {
      const y = event.touches.item(0)?.clientY;
      // A finger moving down scrolls the content up.
      if (
        touchY !== undefined &&
        y !== undefined &&
        y > touchY &&
        !scrollsNested(event.target, element)
      ) {
        leaveBottom();
        maybeLoadEarlier(element, true);
      } else markUserScroll();
      touchY = y;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        ["ArrowUp", "PageUp", "Home"].includes(event.key) &&
        !scrollsNested(event.target, element)
      ) {
        leaveBottom();
        maybeLoadEarlier(element, true);
      } else markUserScroll();
    };
    /**
     * How far the user scrolled over a visual. Its iframe takes the wheel and
     * pointer events, so this page may see only the scroll itself.
     * `readingPosition.top` already holds every position the page set, so
     * while the stream has a visual, the rest is the user's.
     */
    const visualScroll = (): number => {
      const moved = element.scrollTop - readingPosition.top;
      // Following the newest output moves down by itself.
      if (moved === 0 || (stickToBottomRef.current && moved > 0)) return 0;
      return element.querySelector(".ohb-visual-frame iframe") ? moved : 0;
    };
    const onScroll = (): void => {
      let movedUp = element.scrollTop < lastTop;
      const maxTop = element.scrollHeight - element.clientHeight;
      // Folding can move the viewport up even after a click or wheel at the
      // bottom. The old position no longer fits the shortened stream.
      if (
        stickToBottomRef.current &&
        lastTop > maxTop + 1 &&
        isNearBottom(element)
      ) {
        userScroll = false;
      } else {
        const moved = visualScroll();
        if (moved !== 0) {
          userScroll = true;
          movedUp = moved < 0;
        }
      }
      lastTop = element.scrollTop;
      // Only a user scroll heading down can re-arm following.
      if (userScroll && !movedUp) {
        stickToBottomRef.current = isNearBottom(element);
      } else if (userScroll && movedUp) {
        stickToBottomRef.current = false;
      }
      readingPosition.top = element.scrollTop;
      readingPosition.sticky = stickToBottomRef.current;
      captureReadingRow(element, readingPosition);
      if (userScroll && stickToBottomRef.current) {
        props.onNearEnd?.();
      }
      const userInput = userScroll;
      userScroll = false;
      maybeLoadEarlier(element, userInput);
    };
    element.addEventListener("scroll", onScroll);
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("pointerdown", markUserScroll);
    element.addEventListener("keydown", onKeyDown);
    return (): void => {
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("pointerdown", markUserScroll);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, [readingPosition, props.onNearEnd, maybeLoadEarlier]);

  useEffect(() => {
    const inner = streamInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      const element = streamRef.current;
      if (element) {
        if (!stickToBottomRef.current)
          restoreReadingRow(element, readingPosition, readingTitleRef.current);
        readingPosition.top = element.scrollTop;
      }
      scheduleStickScroll();
    });
    observer.observe(inner);
    if (streamRef.current) observer.observe(streamRef.current);
    return (): void => {
      observer.disconnect();
    };
  }, [scheduleStickScroll, readingPosition]);

  useEffect(() => {
    return (): void => {
      if (scheduledScrollRef.current !== null) {
        globalThis.clearTimeout(scheduledScrollRef.current);
        scheduledScrollRef.current = null;
      }
    };
  }, []);

  const chatFiles = useContext(ChatFilesContext);

  const openFileRef = (element: HTMLElement): void => {
    const target = element.dataset.fileRef;
    if (!target) return;
    chatFiles?.openTarget(target);
  };

  const onStreamClick = (event: ReactMouseEvent<HTMLElement>): void => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (!(event.target instanceof Element)) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const refElement = event.target.closest<HTMLElement>("[data-file-ref]");
    if (!refElement || !event.currentTarget.contains(refElement)) return;
    event.preventDefault();
    openFileRef(refElement);
  };

  const onStreamKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.defaultPrevented || event.key !== "Enter") return;
    if (!(event.target instanceof Element)) return;
    const refElement = event.target.closest<HTMLElement>("[data-file-ref]");
    if (!refElement || !event.currentTarget.contains(refElement)) return;
    event.preventDefault();
    openFileRef(refElement);
  };

  return (
    <section
      className="ohb-stream"
      ref={streamRef}
      onClick={onStreamClick}
      onKeyDown={onStreamKeyDown}
      onFocusCapture={(event) => {
        focusedProcessElement.current = event.target;
      }}
      onBlurCapture={(event) => {
        if (
          !event.currentTarget.contains(event.relatedTarget) &&
          !event.target.closest("[hidden]")
        ) {
          focusedProcessElement.current = null;
        }
      }}
    >
      <div className="ohb-stream-inner" ref={streamInnerRef}>
        {props.historyHasMore || props.historyStale ? (
          // One fixed-height slot in every state; only a spinner shows.
          <div className="ohb-history-slot">
            <div className="ohb-visually-hidden" role="status">
              {props.historyState === "loading"
                ? t("conversation.loadingEarlier")
                : ""}
            </div>
            {props.historyState === "loading" ? <Spinner /> : null}
          </div>
        ) : null}
        {timelineItems.map((item) =>
          item.kind === "message" ? (
            <Fragment key={`message:${item.message.id}`}>
              {(beforeProcess.get(item.message.id) ?? []).map(renderDuration)}
              <div
                className={
                  activityRow(activity, isGroupOpen, item.message.id).continued
                    ? "ohb-activity-continued"
                    : undefined
                }
                data-message-id={item.message.id}
                id={messageDomId(item.message.id)}
                hidden={
                  hiddenIds.has(item.message.id) || isEmptyRow(item.message.id)
                }
              >
                {editingId === item.message.id &&
                editablePrompt(item.message) ? (
                  <UserMessageEditor
                    {...editorSeed(item.message)}
                    hasImages={item.message.parts.some(
                      (part) => part.type === "image",
                    )}
                    listCommands={edit?.listCommands}
                    commandCatalogVersion={edit?.commandCatalogVersion}
                    hints={editHints(item.message)}
                    onCancel={() => {
                      setEditingId(null);
                    }}
                    onSend={async (input, signal) => {
                      const id = item.message.id;
                      const promptId = editablePrompt(item.message)?.promptId;
                      if (!edit || promptId === undefined)
                        return { status: "cancelled" };
                      const result = await edit.send(promptId, input, signal);
                      // Another bubble may have opened meanwhile; keep it.
                      if (result.status === "sent")
                        setEditingId((current) =>
                          current === id ? null : current,
                        );
                      return result;
                    }}
                  />
                ) : (
                  <MessageRow
                    message={item.message}
                    activeRunId={activeRunId}
                    activity={rowActivity}
                    loadImage={chatFiles?.loadImage}
                    steerState={
                      props.unconsumedSteers?.find(
                        (input) => input.messageId === item.message.id,
                      )?.state
                    }
                    reasoning={props.reasoningByMessageId[item.message.id]}
                    reasoningIdPrefix={`${messageDomId(item.message.id)}-reasoning`}
                    reasoningHidden={(
                      beforeAnswer.get(item.message.id) ?? []
                    ).some((process) => process.foldable && !isOpen(process))}
                    beforeText={(beforeAnswer.get(item.message.id) ?? [])
                      .filter((process) => !process.foldable)
                      .map(renderDuration)}
                    afterText={turnEnd(item.message.id, true)}
                    actions={messageActions(item.message)}
                    expandSignal={
                      props.anchorMessageId === item.message.id
                        ? props.anchorToken
                        : undefined
                    }
                  />
                )}
                {turnEnd(item.message.id, false)}
                {undoRevert && undoAfterId === item.message.id
                  ? undoRow()
                  : null}
                {renderPromptError(item.message.id)}
              </div>
            </Fragment>
          ) : (
            <PromptProjectionRow key={`prompt:${item.row.id}`} row={item.row} />
          ),
        )}
        {leadingProcesses.flatMap((process) => [
          renderDuration(process),
          renderTurnError(process),
        ])}
        {undoRevert && !undoAnswerId && !undoAfterId ? undoRow() : null}
        {props.commandNotices}
        <div className="ohb-visually-hidden" role="status">
          {failureAnnouncement}
        </div>
        <RunStatusRow
          run={props.activeRun}
          startedAt={runStartedAt(props.activeRun, props.prompts)}
          status={
            props.isRunning || props.compacting
              ? projectRunStatus({
                  compacting: props.compacting,
                  messages,
                  run: props.activeRun,
                })
              : undefined
          }
        />
        {sshFailure ? <SshAccessPrompt result={sshFailure} /> : null}
        {props.compactNotice ? (
          <div className="ohb-compact-notice" role="status">
            {props.compactNotice}
          </div>
        ) : null}
      </div>
      {props.onAskInSideChat && props.variant !== "side-chat" ? (
        <SelectionAction
          container={streamRef}
          label={t("conversation.askSide")}
          icon={MessageCircleQuestion}
          onAction={props.onAskInSideChat}
        />
      ) : null}
    </section>
  );
}

function PromptProjectionRow(props: {
  readonly row: PromptProjectionModel;
}): ReactElement {
  const { t } = useI18n();
  return (
    <div
      className={`ohb-message-pending ${
        props.row.error === undefined ? "" : "ohb-message-prompt-error"
      }`}
      data-client-request-id={props.row.clientRequestId}
      data-user-message-id={props.row.id}
    >
      {props.row.imageNames?.length ? (
        <ImageCards
          className="ohb-message-images"
          images={props.row.imageNames.map((name, index) => ({
            key: `${props.row.id}:${String(index)}`,
            name,
            status: props.row.error === undefined ? "loading" : "unavailable",
          }))}
          label={t("conversation.images")}
          onOpen={() => undefined}
        />
      ) : null}
      <MessageRow
        message={{
          createdAt: props.row.createdAt,
          id: props.row.id,
          parts:
            props.row.text === "" && props.row.imageNames?.length
              ? []
              : [{ text: props.row.text, type: "text" }],
          role: "user",
        }}
      />
      {props.row.label === undefined ? null : (
        <span className="ohb-message-pending-label">{props.row.label}</span>
      )}
      {props.row.error === undefined ? null : (
        <span className="ohb-message-prompt-error-text" role="alert">
          {props.row.error}
        </span>
      )}
    </div>
  );
}
