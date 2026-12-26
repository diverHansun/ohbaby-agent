import { Box, Text } from "ink";
import type { UiMessage } from "ohbaby-sdk";
import { memo, useContext, type ReactElement } from "react";
import {
  TranscriptDocumentContext,
  LiveTailRefContext,
  useTuiLayout,
} from "../../layout/context.js";
import type { TuiReasoningViewState } from "../../store/snapshot.js";
import type { TranscriptItem } from "../../store/transcript.js";
import { transcriptAnchorId } from "../../store/transcript-layout.js";
import {
  MessageRow,
  MessageParts,
  renderMessageParts,
  renderToolGroupParts,
  type RenderedPart,
} from "../message/message-row.js";
import { useTheme } from "../../theme/index.js";
import { clampRenderedPartsToTail } from "./live-tail-window.js";

const BLANK_ROW: RenderedPart = {
  color: undefined,
  dimColor: false,
  indent: 0,
  index: 0,
  text: " ",
};

export interface LiveTailProps {
  readonly toolsExpanded?: boolean;
  /** What may still change, in order: a growing group, the live message. */
  readonly items: readonly TranscriptItem[];
  readonly reasoning?: TuiReasoningViewState;
}

export const LiveTail = memo(function LiveTail({
  items,
  reasoning,
  toolsExpanded = false,
}: LiveTailProps): ReactElement | null {
  const layout = useTuiLayout();
  const liveTailRef = useContext(LiveTailRefContext);
  const theme = useTheme();
  const fullDocument = useContext(TranscriptDocumentContext);

  if (items.length === 0) {
    return null;
  }

  // The blank row is there from the start, so a finished step adds none.
  if (fullDocument)
    return (
      <Box flexDirection="column" marginBottom={1}>
        {items.map((item) => (
          <MessageRow
            key={item.id}
            anchorId={transcriptAnchorId(item.messageId, item.partStart ?? 0)}
            bottomMargin={item.spacing ? 1 : 0}
            message={item.message}
            contentWidth={layout.contentWidth}
            reasoning={reasoning}
            toolsExpanded={toolsExpanded}
            toolGroup={item.toolGroup}
          />
        ))}
      </Box>
    );

  // The live items share one row budget. They belong to one step, or to a
  // group of the assistant's lookups before it, so any of them names the role.
  const { message } = items[items.length - 1];
  const partWidth = Math.max(
    1,
    layout.contentWidth - (message.role === "user" ? 2 : 0),
  );
  const rendered = items
    .flatMap((item) => [
      ...(item.toolGroup
        ? renderToolGroupParts(item.message, partWidth, theme, item.toolGroup)
        : renderMessageParts(
            item.message,
            partWidth,
            theme,
            reasoning,
            toolsExpanded,
            true,
          )),
      ...(item.spacing ? [BLANK_ROW] : []),
    ])
    .map((part, index) => ({ ...part, index }));
  const window = clampRenderedPartsToTail(
    rendered,
    Math.max(0, layout.liveTailRows - (liveTailRef ? 1 : 0)),
  );

  return (
    <Box
      ref={liveTailRef}
      flexDirection="column"
      marginBottom={liveTailRef ? 0 : 1}
      paddingBottom={liveTailRef && layout.liveTailRows > 0 ? 1 : 0}
      maxHeight={layout.liveTailRows}
      overflow="hidden"
    >
      {window.hiddenLineCount > 0 && layout.liveTailRows > 0 ? (
        <Text dimColor>
          ... (+{String(window.hiddenLineCount)} earlier lines)
        </Text>
      ) : null}
      <MessageParts message={message} parts={window.parts} />
    </Box>
  );
});

export function PendingSteers({
  messages,
}: {
  readonly messages?: readonly UiMessage[];
}): ReactElement | null {
  const { contentWidth } = useTuiLayout();
  if (!messages?.length) return null;
  return (
    <Box flexDirection="column">
      {messages.map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          contentWidth={contentWidth}
        />
      ))}
    </Box>
  );
}
