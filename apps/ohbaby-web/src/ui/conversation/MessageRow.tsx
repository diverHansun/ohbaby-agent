import { useI18n } from "../../i18n/index.js";
import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import { Fragment, useContext, type ReactElement, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { ConversationPresentation } from "./ConversationPresentation.js";
import type { ReasoningViewState } from "../../api/daemon/wire.js";
import { MarkdownBlock, StreamingMarkdown } from "../shared/MarkdownBlock.js";
import type { MarkdownImageLoader } from "../shared/markdown-images.js";
import { rowEntries } from "./message-parts.js";
import { isCompactionMessage } from "./message-text.js";
import { activityKey, LIVE_REASONING } from "./activity-groups.js";
import {
  OrphanToolResultCard,
  ToolCard,
  type ToolCardPlacement,
} from "./tool-card.js";
import { BackgroundTaskEntry, backgroundJobId } from "./BackgroundTaskEntry.js";
import { CollapsibleUserText } from "./CollapsibleUserText.js";
import { MessageImages, messageImageParts } from "./MessageImages.js";
import { SkillToken } from "../shared/SkillToken.js";
import { skillMarkerName, splitSkillText } from "./skill-text.js";

const outputLimitLabels = {
  text: "conversation.cutoff",
  tool_calls: "conversation.cutoffTools",
  no_text: "conversation.cutoffText",
} as const satisfies Record<NonNullable<UiMessage["outputLimit"]>, string>;

/** Where a row's entries sit in the groups of tool calls around them. */
export interface RowActivity {
  /** The group title drawn before this entry, when it leads one. */
  readonly title: (key: string) => ReactNode;
  readonly placement: (key: string) => ToolCardPlacement;
}

export function MessageRow(props: {
  readonly activity?: RowActivity;
  readonly steerState?: "unconsumed" | "unconfirmed";
  readonly message: UiMessage;
  readonly activeRunId?: string;
  readonly reasoning?: ReasoningViewState;
  readonly beforeText?: ReactNode;
  readonly reasoningHidden?: boolean;
  /** The turn's error line already says why it stopped; skip the app's note. */
  readonly hideInterruptionNote?: boolean;
  readonly reasoningIdPrefix?: string;
  /** The action row under the body (copy, and later Edit and fork). */
  readonly actions?: ReactNode;
  /** A search jump's token for this message: a folded user message opens. */
  readonly expandSignal?: string;
  /** Loads local Markdown images for completed messages. */
  readonly loadImage?: MarkdownImageLoader;
}): ReactElement | null {
  const { t } = useI18n();
  const presentation = useContext(ConversationPresentation);
  const delegation = presentation.executions?.find(
    (item) => item.childUserMessageId === props.message.id,
  );
  const liveReasoningKey = activityKey(props.message.id, LIVE_REASONING);
  const isUser = props.message.role === "user";
  const isCompaction = isCompactionMessage(props.message);
  // A user's own words show as typed; a compaction summary stays markdown.
  const plainUser = isUser && !isCompaction;
  // The daemon can publish partial text before attaching a completion status.
  const isStreaming =
    props.message.status === "streaming" ||
    (props.message.role === "assistant" &&
      props.message.status === undefined &&
      props.activeRunId !== undefined &&
      props.message.runId === props.activeRunId);
  const { entries: pairedParts, parts: visibleParts } = rowEntries(
    props.message,
    props.hideInterruptionNote,
  );
  const imageParts = messageImageParts(props.message);
  const firstText = pairedParts.findIndex(
    (entry) => entry.kind === "part" && entry.part.type === "text",
  );
  // Nothing to show: the row's wrapper collapses through CSS :empty.
  if (
    props.reasoning === undefined &&
    visibleParts.length === 0 &&
    !props.message.outputLimit
  ) {
    return null;
  }
  // Images alone: the cards, with no empty bubble under them.
  const imagesOnly =
    imageParts.length > 0 &&
    plainUser &&
    props.reasoning === undefined &&
    props.steerState === undefined &&
    presentation.fromParent !== true &&
    !visibleParts.some((part) => part.type === "text" && part.text !== "");
  return (
    <article
      aria-label={t(`conversation.${props.message.role}`)}
      className={`ohb-message ohb-message-${props.message.role}${isCompaction ? " ohb-message-compaction" : ""}`}
    >
      {imageParts.length === 0 ? null : (
        <MessageImages messageId={props.message.id} parts={imageParts} />
      )}
      {imagesOnly ? null : (
        <div
          className={`ohb-message-body ${
            isUser ? "ohb-message-user-bubble" : "ohb-message-assistant-bare"
          }`}
        >
          {props.steerState ? (
            <small role="status">
              {props.steerState === "unconfirmed"
                ? t("composer.unconfirmed")
                : t("composer.unprocessed")}
            </small>
          ) : null}
          {isUser && presentation.fromParent ? (
            <div className="ohb-parent-source">
              {t("conversation.fromParent")}
              {delegation?.status === "queued" ? (
                <span>{t("composer.queued")}</span>
              ) : null}
            </div>
          ) : null}
          {props.reasoning ? props.activity?.title(liveReasoningKey) : null}
          {props.reasoning ? (
            <ReasoningDetails
              open={!props.reasoning.folded}
              label={t("conversation.thought")}
              hidden={props.reasoningHidden}
              placement={props.activity?.placement(liveReasoningKey)}
              id={
                props.reasoningIdPrefix
                  ? `${props.reasoningIdPrefix}-live`
                  : undefined
              }
              text={props.reasoning.content}
            />
          ) : null}
          {plainUser ? (
            <CollapsibleUserText
              expandSignal={props.expandSignal}
              rich={presentation.fromParent === true}
            >
              {presentation.fromParent ? (
                visibleParts.map((part, index) =>
                  part.type === "text" ? (
                    <MarkdownBlock
                      key={`${props.message.id}-${messagePartKey(visibleParts, index)}`}
                      text={part.text}
                      fileLinks
                      loadImage={props.loadImage}
                      remoteImages
                    />
                  ) : null,
                )
              ) : (
                <UserText parts={visibleParts} />
              )}
            </CollapsibleUserText>
          ) : null}
          {(plainUser ? [] : pairedParts).map((entry, index) => {
            const entryKey = activityKey(props.message.id, entry);
            const title = props.activity?.title(entryKey);
            const placement = props.activity?.placement(entryKey);
            // The title is a sibling, so gaining one never remounts the card.
            if (entry.kind === "tool") {
              const key = `${props.message.id}-tool-${entry.call.id}`;
              const custom = presentation.renderTool?.(
                props.message,
                entry.call,
                entry.result,
              );
              if (custom !== undefined)
                return (
                  <Fragment key={key}>
                    {title}
                    <div
                      className={placement?.className}
                      data-activity-member={placement?.memberKey}
                      hidden={placement?.hidden}
                    >
                      {custom}
                    </div>
                  </Fragment>
                );
              const jobId = backgroundJobId(entry.call, entry.result);
              if (jobId)
                return (
                  <div className="ohb-delegation" key={key}>
                    <ToolCard call={entry.call} result={entry.result} />
                    <BackgroundTaskEntry jobId={jobId} />
                  </div>
                );
              return (
                <Fragment key={key}>
                  {title}
                  <ToolCard
                    call={entry.call}
                    placement={placement}
                    result={entry.result}
                  />
                </Fragment>
              );
            }
            if (entry.kind === "orphan-result") {
              return (
                <Fragment
                  key={`${props.message.id}-orphan-result-${entry.result.callId}`}
                >
                  {title}
                  <OrphanToolResultCard
                    placement={placement}
                    result={entry.result}
                  />
                </Fragment>
              );
            }
            return (
              <Fragment
                key={`${props.message.id}-${messagePartKey(visibleParts, entry.sourceIndex)}`}
              >
                {index === firstText ? props.beforeText : null}
                {title}
                <MessagePart
                  placement={placement}
                  isStreaming={isStreaming}
                  rich={props.message.role === "assistant" && !isCompaction}
                  part={entry.part}
                  loadImage={props.loadImage}
                  hidden={
                    entry.part.type === "reasoning" && props.reasoningHidden
                  }
                  id={
                    entry.part.type === "reasoning" && props.reasoningIdPrefix
                      ? `${props.reasoningIdPrefix}-${String(entry.sourceIndex)}`
                      : undefined
                  }
                />
              </Fragment>
            );
          })}
          {props.message.outputLimit ? (
            <small className="ohb-message-output-limit">
              {t(outputLimitLabels[props.message.outputLimit])}
            </small>
          ) : null}
        </div>
      )}
      {props.actions}
    </article>
  );
}

function messagePartKey(
  parts: readonly UiMessagePart[],
  index: number,
): string {
  const part = parts[index];
  if (part.id) return part.id;
  if (part.type === "tool-call") {
    return `tool-call-${part.call.id}`;
  }
  if (part.type === "tool-result") {
    return `tool-result-${part.result.callId}`;
  }
  const typeIndex = parts
    .slice(0, index)
    .filter((candidate) => candidate.type === part.type).length;
  return `${part.type}-${String(typeIndex)}`;
}

function MessagePart(props: {
  readonly isStreaming: boolean;
  /**
   * Assistant answers show formulas, and once finished Mermaid diagrams,
   * interactive visuals and remote images.
   */
  readonly rich: boolean;
  readonly part: UiMessagePart;
  readonly loadImage?: MarkdownImageLoader;
  readonly hidden?: boolean;
  readonly id?: string;
  readonly placement?: ToolCardPlacement;
}): ReactElement | null {
  const { t } = useI18n();
  switch (props.part.type) {
    case "image":
      // Shown as cards above the message body (MessageImages).
      return null;
    case "text":
      return props.isStreaming ? (
        <StreamingMarkdown
          text={props.part.text}
          math={props.rich}
          visuals={props.rich}
          fileLinks
        />
      ) : (
        <MarkdownBlock
          text={props.part.text}
          diagrams={props.rich}
          visuals={props.rich}
          math={props.rich}
          fileLinks
          loadImage={props.loadImage}
          remoteImages={props.rich}
        />
      );
    case "reasoning":
      return (
        <ReasoningDetails
          open={props.part.endReason === undefined}
          hidden={props.hidden}
          id={props.id}
          placement={props.placement}
          text={props.part.text}
          label={
            <>
              {t("conversation.thought")}
              {props.part.endReason === "interrupted"
                ? ` · ${t("conversation.interrupted")}`
                : props.part.endReason === "failed"
                  ? ` · ${t("conversation.failed")}`
                  : ""}
              {props.part.saveState === "pending"
                ? ` · ${t("conversation.saving")}`
                : props.part.saveState === "failed"
                  ? ` · ${t("conversation.notSaved")}`
                  : ""}
            </>
          }
        />
      );
    case "tool-call":
      return <ToolCard call={props.part.call} result={undefined} />;
    case "tool-result":
      return <OrphanToolResultCard result={props.part.result} />;
  }
}

/**
 * The user's words exactly as typed: plain text, no markdown (frontend 05
 * §2.7). A marked skill call shows its token first, then the request.
 */
function UserText(props: {
  readonly parts: readonly UiMessagePart[];
}): ReactElement {
  const texts = props.parts.flatMap((part) =>
    part.type === "text" ? [part] : [],
  );
  const { skill, text } = splitSkillText(
    texts.map((part) => part.text).join("\n\n"),
    skillMarkerName(texts[0]?.metadata),
  );
  return (
    <>
      {skill === null ? null : <SkillToken name={skill} />}
      {text === "" ? null : <span className="ohb-user-text-body">{text}</span>}
    </>
  );
}

export function visibleMessageText(message: UiMessage): string {
  return message.parts
    .map((part) =>
      part.type === "text" || part.type === "reasoning" ? part.text : "",
    )
    .join("");
}

function ReasoningDetails(props: {
  readonly open: boolean;
  readonly label: ReactNode;
  readonly text: string;
  readonly hidden?: boolean;
  readonly id?: string;
  readonly placement?: ToolCardPlacement;
}): ReactElement {
  const { t } = useI18n();
  return (
    <details
      className={`ohb-reasoning${props.placement?.className ?? ""}`}
      data-activity-member={props.placement?.memberKey}
      open={props.open}
      hidden={props.hidden === true || props.placement?.hidden}
      id={props.id}
    >
      <summary>
        <span>{props.label}</span>
        <ChevronRight
          size={12}
          className="ohb-thought-chevron"
          aria-hidden="true"
        />
      </summary>
      <pre tabIndex={0} aria-label={t("conversation.reasoning")}>
        {props.text}
      </pre>
    </details>
  );
}
