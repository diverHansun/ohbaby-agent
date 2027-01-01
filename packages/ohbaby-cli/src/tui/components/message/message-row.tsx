import type { UiToolExecution } from "ohbaby-sdk";
import { useExecutionDuration } from "../execution-duration.js";
import { Box, Text, measureElement, type DOMElement } from "ink";
import {
  TranscriptAnchorContext,
  TranscriptWindowContext,
} from "../../layout/context.js";
import {
  isToolStoppedByUser,
  type UiMessage,
  type UiMessagePart,
  type UiToolCall,
  type UiToolResult,
} from "ohbaby-sdk";
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
  type ReactElement,
} from "react";
import { mdToAnsi } from "../../render/markdown.js";
import { visibleWidth, wrapAnsi } from "../../render/wrap.js";
import type { TuiReasoningViewState } from "../../store/snapshot.js";
import { useTheme, type Theme } from "../../theme/index.js";
import {
  renderToolLabelParts,
  renderToolPart,
  toolError,
} from "./parts/tool-part.js";

import { renderToolDisplay } from "./parts/tool-display.js";
import { renderToolGroup } from "./parts/tool-group.js";
import {
  TOOL_DURATION_MINIMUM_MS,
  TOOL_MARKER_WIDTH,
  toolDurationText,
  toolMarker,
  toolOutcomeText,
  toolSuffixWidth,
  type ToolMarker,
} from "./parts/tool-marker.js";

import {
  isInterruptionNote,
  outputLimitLabel,
  type TranscriptItem,
} from "../../store/transcript.js";

export interface MessageRowProps {
  readonly steerState?: "unconsumed" | "unconfirmed";
  readonly anchorId?: string;
  /** Bottom margin rows; 0 for transcript fragments that continue below. */
  readonly bottomMargin?: number;
  readonly contentWidth: number;
  readonly message: UiMessage;
  readonly reasoning?: TuiReasoningViewState;
  readonly toolsExpanded?: boolean;
  /** `message` holds one group of lookups, drawn as a single title. */
  readonly toolGroup?: TranscriptItem["toolGroup"];
}

export type PairedMessagePart =
  | {
      readonly index: number;
      readonly kind: "part";
      readonly part: UiMessagePart;
    }
  | {
      readonly call: UiToolCall;
      readonly index: number;
      readonly kind: "tool";
      readonly result?: UiToolResult;
    };

export const MessageRow = memo(function MessageRow({
  steerState,
  anchorId,
  bottomMargin = 1,
  contentWidth,
  message,
  reasoning,
  toolsExpanded = false,
  toolGroup,
}: MessageRowProps): ReactElement {
  const theme = useTheme();
  const anchors = useContext(TranscriptAnchorContext);
  const window = useContext(TranscriptWindowContext);
  const element = useRef<DOMElement | null>(null);
  const [measured, setMeasured] = useState<{
    message: UiMessage;
    width: number;
    theme: Theme;
    expanded: boolean;
    steerState?: "unconsumed" | "unconfirmed";
    height: number;
  }>();
  const valid =
    measured?.message === message &&
    measured.width === contentWidth &&
    measured.theme === theme &&
    measured.expanded === toolsExpanded &&
    measured.steerState === steerState;
  const geometry = element.current
    ? measureElement(element.current)
    : undefined;
  // Keep a measured spacer and anchor for sealed offscreen messages. Their
  // complete content is still available; mounting it again needs no network IO.
  const hidden = Boolean(
    anchorId &&
    message.status !== "streaming" &&
    window &&
    geometry &&
    valid &&
    (geometry.y + geometry.height < window.top - window.height ||
      geometry.y > window.top + window.height * 3),
  );
  useLayoutEffect(() => {
    if (!anchorId || !window || !element.current || valid) return;
    setMeasured({
      message,
      width: contentWidth,
      theme,
      expanded: toolsExpanded,
      steerState,
      height: measureElement(element.current).height,
    });
  });
  const register = useCallback(
    (node: DOMElement | null): void => {
      element.current = node;
      const id = anchorId ?? message.id;
      if (node) anchors?.set(id, node);
      else anchors?.delete(id);
    },
    [anchors, anchorId, message.id],
  );
  const partWidth = Math.max(
    1,
    contentWidth - (message.role === "user" ? 2 : 0),
  );
  // Scrolling changes the viewport, not the message. Reuse both its formatted
  // parts and React children until the content or presentation changes.
  const content = useMemo(
    () => (
      <MessageParts
        message={message}
        parts={
          toolGroup
            ? renderToolGroupParts(message, partWidth, theme, toolGroup)
            : renderMessageParts(
                message,
                partWidth,
                theme,
                reasoning,
                toolsExpanded,
                true,
              )
        }
      />
    ),
    [message, partWidth, theme, reasoning, toolsExpanded, toolGroup],
  );
  if (hidden && measured)
    return (
      <Box
        ref={register}
        height={measured.height}
        marginBottom={bottomMargin}
        flexShrink={0}
      />
    );

  return (
    <Box ref={register} flexDirection="column" marginBottom={bottomMargin}>
      {steerState ? (
        <Text dimColor>
          {steerState === "unconfirmed"
            ? "Processing unconfirmed"
            : "Not processed"}
        </Text>
      ) : null}
      {content}
    </Box>
  );
});

export function MessageParts({
  message,
  parts,
}: {
  readonly message: UiMessage;
  readonly parts: readonly RenderedPart[];
}): ReactElement {
  return (
    <>
      {parts.map((part) => (
        <Box key={`${message.id}_${String(part.index)}`}>
          {renderTextPart(message, part)}
        </Box>
      ))}
    </>
  );
}

export function pairToolCallResult(
  parts: readonly UiMessagePart[],
): readonly PairedMessagePart[] {
  const paired: PairedMessagePart[] = [];
  const callIds = new Set<string>();
  for (const part of parts) {
    if (part.type === "tool-call") {
      callIds.add(part.call.id);
    }
  }

  const resultByCallId = new Map<string, UiToolResult>();
  for (const part of parts) {
    if (
      part.type === "tool-result" &&
      !resultByCallId.has(part.result.callId)
    ) {
      resultByCallId.set(part.result.callId, part.result);
    }
  }

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];

    if (part.type === "tool-call") {
      paired.push({
        call: part.call,
        index,
        kind: "tool",
        result: resultByCallId.get(part.call.id),
      });
      continue;
    }

    if (part.type === "tool-result" && callIds.has(part.result.callId)) {
      continue;
    }

    paired.push({ index, kind: "part", part });
  }

  return paired;
}

/** What follows a tool title, with the columns the title left free for it. */
export interface ToolSuffixFacts {
  readonly callId: string;
  readonly execution: UiToolExecution;
  readonly width: number;
}

export interface RenderedPart {
  readonly width?: number;
  readonly backgroundColor?: string;
  readonly color: string | undefined;
  readonly dimColor: boolean;
  readonly gutterColor?: string;
  readonly indent: number;
  readonly index: number;
  /** A tool title's status, drawn in the first two columns of its indent. */
  readonly marker?: ToolMarker;
  readonly suffix?: ToolSuffixFacts;
  readonly segments?: readonly RenderedTextSegment[];
  readonly text: string;
}

export interface RenderedTextSegment {
  readonly color: string | undefined;
  readonly dimColor?: boolean;
  readonly text: string;
}

export function renderMessageParts(
  message: UiMessage,
  partWidth: number,
  theme: Theme,
  _reasoning?: TuiReasoningViewState,
  toolsExpanded = false,
  /** Only callers that draw `suffix` reserve room for it in the title. */
  toolSuffixes = false,
): readonly RenderedPart[] {
  const rendered: RenderedPart[] = [];

  for (const part of pairToolCallResult(message.parts)) {
    const indent = message.role === "user" ? 0 : pairedPartIndent(part);
    const execution =
      part.kind === "tool"
        ? (part.result?.execution ?? part.call.execution)
        : undefined;
    const width = Math.max(1, partWidth - indent);
    const suffixWidth = toolSuffixes ? toolSuffixWidth(execution, width) : 0;
    const renderedPart = renderPairedMessagePart(
      message,
      part,
      width,
      theme,
      toolsExpanded,
      suffixWidth,
    );
    if (renderedPart.text === "") {
      continue;
    }

    rendered.push({
      width: partWidth,
      backgroundColor:
        message.role === "user" ? theme.message.userBlockBg : undefined,
      color:
        message.role === "user"
          ? theme.role.user
          : pairedPartColor(part, theme),
      dimColor:
        part.kind === "part" &&
        part.part.metadata?.kind === "context-compaction",
      gutterColor:
        message.role === "user" ? theme.message.userGutter : undefined,
      indent,
      index: part.index,
      ...(part.kind === "tool"
        ? { marker: toolMarker(part.call, part.result, theme) }
        : {}),
      ...(part.kind === "tool" && execution && suffixWidth > 0
        ? { suffix: { callId: part.call.id, execution, width: suffixWidth } }
        : {}),
      ...(renderedPart.segments === undefined
        ? {}
        : { segments: renderedPart.segments }),
      text: renderedPart.text,
    });
  }

  if (message.runtimeInputKind === "user-steer" && !message.deliveryPending) {
    const time = new Date(message.createdAt);
    if (Number.isFinite(time.getTime())) {
      rendered.push({
        color: undefined,
        dimColor: true,
        indent: 0,
        index: message.parts.length,
        text: time.toLocaleTimeString(undefined, {
          hour: "2-digit",
          minute: "2-digit",
        }),
      });
    }
  }
  const cutOff = outputLimitLabel(message);
  if (cutOff) {
    rendered.push({
      color: undefined,
      dimColor: true,
      indent: 0,
      index: message.parts.length,
      text: cutOff,
    });
  }

  return rendered;
}

/** The single part that stands for a group of lookups. */
export function renderToolGroupParts(
  message: UiMessage,
  partWidth: number,
  theme: Theme,
  toolGroup: "open" | "closed",
): readonly RenderedPart[] {
  const { marker, segments } = renderToolGroup(
    pairToolCallResult(message.parts).flatMap((part) =>
      part.kind === "tool" ? [part] : [],
    ),
    Math.max(1, partWidth - TOOL_MARKER_WIDTH),
    theme,
    toolGroup === "open",
  );
  return [
    {
      width: partWidth,
      color: theme.tool.name,
      dimColor: false,
      indent: TOOL_MARKER_WIDTH,
      index: 0,
      marker,
      segments,
      text: segments.map(({ text }) => text).join(""),
    },
  ];
}

function renderTextPart(message: UiMessage, part: RenderedPart): ReactElement {
  if (message.role !== "user") {
    const suffix = part.suffix ? <ToolSuffix suffix={part.suffix} /> : null;
    // A tool's rows are separated by segments of their own.
    const titleEnd =
      part.segments?.findIndex(({ text }) => text === "\n") ?? -1;
    return (
      <>
        <Box flexShrink={0} width={part.indent}>
          {part.marker ? (
            <Text color={part.marker.color}>{part.marker.symbol}</Text>
          ) : null}
        </Box>
        <Text color={part.color} dimColor={part.dimColor}>
          {part.segments
            ? part.segments.map((segment, index) => (
                <Fragment key={String(index)}>
                  {index === titleEnd ? suffix : null}
                  <Text color={segment.color} dimColor={segment.dimColor}>
                    {segment.text}
                  </Text>
                </Fragment>
              ))
            : part.text}
          {titleEnd < 0 ? suffix : null}
        </Text>
      </>
    );
  }

  return (
    <Box flexDirection="column">
      {part.text.split("\n").map((line, index) => (
        <Text backgroundColor={part.backgroundColor} key={String(index)}>
          <Text color={part.gutterColor}>{"│ "}</Text>
          <Text color={part.color} dimColor={part.dimColor}>
            {line}
            {/* Pad only to extend a fill; bare trailing spaces would just
                pollute copied text. */}
            {part.backgroundColor === undefined
              ? ""
              : " ".repeat(
                  Math.max(
                    0,
                    (part.width ?? visibleWidth(line)) - visibleWidth(line),
                  ),
                )}
          </Text>
        </Text>
      ))}
    </Box>
  );
}

function renderPairedMessagePart(
  message: UiMessage,
  part: PairedMessagePart,
  partWidth: number,
  theme: Theme,
  toolsExpanded: boolean,
  suffixWidth: number,
): {
  readonly segments?: readonly RenderedTextSegment[];
  readonly text: string;
} {
  if (part.kind === "tool") {
    const lines = renderToolDisplay(
      part.call,
      part.result,
      partWidth,
      toolsExpanded,
      theme,
      suffixWidth,
    );
    const segments: RenderedTextSegment[] = [];
    const name = renderToolLabelParts(part.call, part.result).name;
    lines.forEach((line, index) => {
      if (index === 0 && line.text.startsWith(name)) {
        segments.push({
          color: toolNameColor(part.call.name, theme),
          text: name,
        });
        segments.push({
          color: line.color,
          text: line.text.slice(name.length),
        });
      } else
        segments.push({
          color: line.color,
          dimColor: line.dimColor,
          text: line.text,
        });
      if (index < lines.length - 1)
        segments.push({
          color: line.color,
          dimColor: line.dimColor,
          text: "\n",
        });
    });
    return { segments, text: lines.map((line) => line.text).join("\n") };
  }

  if (part.part.type === "tool-result") {
    const result = part.part.result;
    const error = toolError(result, toolsExpanded);
    const body = result.output === "" ? [] : wrapAnsi(result.output, partWidth);
    const shown =
      toolsExpanded || body.length <= 5
        ? body
        : [
            ...body.slice(0, 5),
            ...wrapAnsi(
              `… ${String(body.length - 5)} lines omitted`,
              partWidth,
            ),
          ];
    return {
      text: [
        ...(error ? wrapAnsi(`failed: ${error}`, partWidth) : []),
        ...shown,
        ...(result.outputAvailable === false && !result.error
          ? wrapAnsi("Output unavailable", partWidth)
          : []),
      ].join("\n"),
    };
  }

  return {
    text: renderSingleMessagePart(message, part.part, partWidth, theme),
  };
}

function toolNameColor(name: string, theme: Theme): string {
  if (["read", "glob", "grep", "web_search", "web_fetch"].includes(name))
    return theme.tool.read;
  if (["write", "edit"].includes(name)) return theme.tool.edit;
  return theme.tool.name;
}

function pairedPartIndent(part: PairedMessagePart): number {
  return part.kind === "tool" ||
    part.part.type === "tool-call" ||
    part.part.type === "tool-result"
    ? TOOL_MARKER_WIDTH
    : 0;
}

function renderSingleMessagePart(
  message: UiMessage,
  part: UiMessagePart,
  partWidth: number,
  theme: Theme,
): string {
  switch (part.type) {
    case "text":
      if (isInterruptionNote(part)) return "";
      return message.role === "assistant"
        ? mdToAnsi(part.text, { width: partWidth, theme }).join("\n")
        : wrapAnsi(part.text, partWidth).join("\n");
    case "reasoning":
      return part.saveState === "failed" ? "Reasoning could not be saved" : "";
    case "image":
      return wrapAnsi(`[image: ${part.name}]`, partWidth).join("\n");
    case "tool-call":
    case "tool-result":
      return wrapAnsi(renderToolPart(part), partWidth).join("\n");
  }
}

function pairedPartColor(
  part: PairedMessagePart,
  theme: Theme,
): string | undefined {
  if (part.kind === "tool") {
    return (part.call.status === "failed" || part.result?.error) &&
      !isToolStoppedByUser(part.call, part.result)
      ? theme.tool.failed
      : theme.tool.name;
  }

  switch (part.part.type) {
    case "tool-call":
      return part.part.call.status === "failed"
        ? theme.tool.failed
        : theme.tool.name;
    case "tool-result":
      return part.part.result.error ? theme.tool.failed : theme.tool.success;
    case "reasoning":
      return part.part.saveState === "failed"
        ? theme.status.error
        : theme.reasoning;
    case "text":
    case "image":
      return undefined;
  }
}

/** Outcome and duration, right after the first row of a tool's title. */
function ToolSuffix({
  suffix,
}: {
  readonly suffix: ToolSuffixFacts;
}): ReactElement {
  const theme = useTheme();
  const { callId, execution, width } = suffix;
  const duration = toolDurationText(
    useExecutionDuration(
      callId,
      execution.executionStartedAt,
      execution.endedAt,
      TOOL_DURATION_MINIMUM_MS,
    ),
  );
  const outcome = toolOutcomeText(execution);
  // A call running past an hour outgrows its reserved columns until it ends.
  const fits = visibleWidth(`${duration}${outcome}`) <= width;
  return (
    <Text color={theme.text.dim}>
      {fits ? `${duration}${outcome}` : outcome}
    </Text>
  );
}
