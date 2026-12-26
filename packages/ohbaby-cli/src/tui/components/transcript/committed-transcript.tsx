import type { UiUnconsumedSteer } from "ohbaby-sdk";
import { Box, useStdout } from "ink";
import { memo, useContext, type ReactElement } from "react";
import {
  TranscriptDocumentContext,
  useTuiLayout,
} from "../../layout/context.js";
import type { TranscriptItem } from "../../store/transcript.js";
import { transcriptAnchorId } from "../../store/transcript-layout.js";
import { ReplayableTranscript } from "./replayable-transcript.js";
import { PromptCompletion } from "./prompt-completion.js";
import { MessageRow } from "../message/message-row.js";

export interface CommittedTranscriptProps {
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly toolsExpanded?: boolean;
  readonly items: readonly TranscriptItem[];
}

interface StaticTranscriptDecisionInput {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isTTY?: boolean;
  readonly platform?: NodeJS.Platform;
}

export const CommittedTranscript = memo(function CommittedTranscript({
  unconsumedSteers,
  items,
  toolsExpanded = false,
}: CommittedTranscriptProps): ReactElement {
  const layout = useTuiLayout();
  const { stdout } = useStdout();
  const fullDocument = useContext(TranscriptDocumentContext);
  const useStatic =
    !fullDocument &&
    shouldUseStaticTranscript({
      isTTY: "isTTY" in stdout && stdout.isTTY === true,
    });

  if (useStatic) {
    return (
      <ReplayableTranscript
        unconsumedSteers={unconsumedSteers}
        items={items}
        toolsExpanded={toolsExpanded}
      />
    );
  }

  return (
    <Box flexDirection="column">
      {items.map((item) =>
        item.turnCompletion ? (
          <PromptCompletion key={item.id} turn={item.turnCompletion} />
        ) : (
          <MessageRow
            anchorId={transcriptAnchorId(item.messageId, item.partStart ?? 0)}
            bottomMargin={item.spacing ? 1 : 0}
            contentWidth={layout.contentWidth}
            key={item.id}
            toolsExpanded={toolsExpanded}
            message={item.message}
            toolGroup={item.toolGroup}
            steerState={
              unconsumedSteers?.find(
                (input) => input.messageId === item.messageId,
              )?.state
            }
          />
        ),
      )}
    </Box>
  );
});

export function shouldUseStaticTranscript(
  input: StaticTranscriptDecisionInput = {},
): boolean {
  const env = input.env ?? process.env;
  const override = env.OHBABY_TUI_STATIC_TRANSCRIPT?.trim();

  if (override === "0" || override?.toLowerCase() === "false") {
    return false;
  }

  if (override === "1" || override?.toLowerCase() === "true") {
    return true;
  }

  return input.isTTY === true;
}
