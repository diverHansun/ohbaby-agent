import { useExecutionDuration } from "../execution-duration.js";
import { turnTriggerLabel, type UiTurn, type UiTurnEnding } from "ohbaby-sdk";
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import { useTheme } from "../../theme/index.js";

/** What an end line says for a turn that stopped short. */
export const TURN_ENDING_TEXT: Readonly<Record<UiTurnEnding, string>> = {
  failed: "Failed",
  interrupted: "Interrupted, you can try again",
  shutdown: "Service shut down",
  stopped: "Stopped",
};

/**
 * A turn's end line: what started it when not the user, how it stopped short
 * and its total time. Below it, until the user sends the next prompt, why it
 * was cut off, or pi's red `Error:` line when it failed, with the service's
 * safe reason and, when there was one, the HTTP status.
 */
export function PromptCompletion({
  turn,
}: {
  readonly turn: UiTurn;
}): ReactElement {
  const theme = useTheme();
  const { ending, error, timing } = turn;
  const duration = useExecutionDuration(
    timing.id,
    timing.startedAt === undefined ? undefined : Date.parse(timing.startedAt),
    Date.parse(timing.endedAt),
  );
  const label = turnTriggerLabel(turn.trigger);
  const result = [
    label,
    ending && TURN_ENDING_TEXT[ending],
    timing.recovered
      ? "End time unknown (recovered)"
      : `Total ${duration ?? "—"}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Box marginBottom={1} flexDirection="column">
      <Text dimColor>{result}</Text>
      {error && ending === "failed" ? (
        <Text>
          <Text color={theme.status.error}>Error: {error.message}</Text>
          {error.statusCode === undefined ? null : (
            <Text dimColor> HTTP {error.statusCode}</Text>
          )}
        </Text>
      ) : null}
    </Box>
  );
}
