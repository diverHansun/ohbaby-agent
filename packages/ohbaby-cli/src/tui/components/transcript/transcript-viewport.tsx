import { Box, useStdout } from "ink";
import type { UiMessage, UiNotice, UiRun, UiUnconsumedSteer } from "ohbaby-sdk";
import { useContext, useMemo, type ReactElement } from "react";
import { TranscriptDocumentContext } from "../../layout/context.js";
import type {
  TuiCommandNotice,
  TuiReasoningViewState,
  TuiRuntimeStatus,
} from "../../store/snapshot.js";
import type { TranscriptItem } from "../../store/transcript.js";
import {
  layoutCommittedItems,
  layoutTranscript,
} from "../../store/transcript-layout.js";
import { WorkingSpinner } from "../working-spinner.js";
import { CommandNoticeLane } from "./command-notice-lane.js";
import {
  CommittedTranscript,
  shouldUseStaticTranscript,
} from "./committed-transcript.js";
import { ReplayableTranscript } from "./replayable-transcript.js";
import { LiveTail, PendingSteers } from "./live-tail.js";
import { NoticeLane } from "./notice-lane.js";

export interface TranscriptViewportProps {
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly toolsExpanded?: boolean;
  readonly commandNotices: readonly TuiCommandNotice[];
  readonly committedItems: readonly TranscriptItem[];
  readonly liveMessage: UiMessage | null;
  readonly liveReasoning?: TuiReasoningViewState;
  readonly pendingSteers?: readonly UiMessage[];
  readonly notices: readonly UiNotice[];
  readonly runtime: TuiRuntimeStatus;
  /** The run behind `runtime`, when the status slot may show it. */
  readonly run?: UiRun;
  /** When `run`'s turn began. */
  readonly runStartedAt?: string;
  /** History recalls still out in `run`'s latest step. */
  readonly recalling?: number;
}

export function TranscriptViewport({
  unconsumedSteers,
  toolsExpanded = false,
  commandNotices,
  committedItems,
  liveMessage,
  liveReasoning,
  pendingSteers,
  notices,
  runtime,
  run,
  runStartedAt,
  recalling,
}: TranscriptViewportProps): ReactElement {
  const { stdout } = useStdout();
  const fullDocument = useContext(TranscriptDocumentContext);
  const useStatic =
    !fullDocument &&
    shouldUseStaticTranscript({
      isTTY: "isTTY" in stdout && stdout.isTTY === true,
    });
  // Two steps, so streaming text does not lay out the whole history again.
  const committedLayout = useMemo(
    () => layoutCommittedItems(committedItems, toolsExpanded),
    [committedItems, toolsExpanded],
  );
  const { committed, live, trailingGap } = useMemo(
    () => layoutTranscript(committedLayout, liveMessage, runtime),
    [committedLayout, liveMessage, runtime],
  );
  const gap = trailingGap ? <Box height={1} flexShrink={0} /> : null;
  return (
    <Box flexDirection="column">
      {useStatic ? (
        <ReplayableTranscript
          unconsumedSteers={unconsumedSteers}
          items={committed}
          liveItems={live}
          toolsExpanded={toolsExpanded}
        >
          {gap}
          <CommandNoticeLane commandNotices={commandNotices} />
        </ReplayableTranscript>
      ) : (
        <>
          <CommittedTranscript
            unconsumedSteers={unconsumedSteers}
            items={committed}
            toolsExpanded={toolsExpanded}
          />
          {gap}
          <CommandNoticeLane commandNotices={commandNotices} />
          <LiveTail
            items={live}
            reasoning={liveReasoning}
            toolsExpanded={toolsExpanded}
          />
        </>
      )}
      <PendingSteers messages={pendingSteers} />
      <WorkingSpinner
        runtime={runtime}
        run={run}
        startedAt={runStartedAt}
        recalling={recalling}
      />
      <NoticeLane notices={notices} />
    </Box>
  );
}
