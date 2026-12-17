import { Box, Text, useInput } from "ink";
import type { CoreAPI } from "ohbaby-sdk";
import { useRef, useState } from "react";
import type { ReactElement } from "react";
import type { TuiInteractionRequest } from "../store/snapshot.js";
import { useTheme } from "../theme/index.js";

const SELECT_ONE_PAGE_SIZE = 6;

export interface SelectOneDialogProps {
  readonly client: Pick<CoreAPI, "respondInteraction">;
  readonly interaction: TuiInteractionRequest;
  readonly title: string;
  readonly autoReviewSupported?: boolean;
}

export function SelectOneDialog({
  client,
  interaction,
  title,
  autoReviewSupported,
}: SelectOneDialogProps): ReactElement {
  const theme = useTheme();
  const oldDaemon =
    interaction.subject === "permission" && autoReviewSupported === false;
  const options = (interaction.options ?? []).filter(
    (option) => !oldDaemon || option.id !== "auto-review",
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedIndexRef = useRef(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectIndex = (index: number): void => {
    selectedIndexRef.current = index;
    setSelectedIndex(index);
  };

  const selectPagedIndex = (delta: number): void => {
    if (options.length === 0) {
      selectIndex(0);
      return;
    }
    selectIndex(
      Math.max(
        0,
        Math.min(options.length - 1, selectedIndexRef.current + delta),
      ),
    );
  };

  useInput((value, key) => {
    if (key.shift && (key.pageUp || key.pageDown || key.home || key.end))
      return;
    if (pending) {
      return;
    }

    const numericIndex = Number.parseInt(value, 10) - 1;

    if (
      Number.isInteger(numericIndex) &&
      numericIndex >= 0 &&
      numericIndex < options.length
    ) {
      selectIndex(numericIndex);
      return;
    }

    if (key.upArrow || key.leftArrow) {
      selectIndex(
        options.length === 0
          ? 0
          : (selectedIndexRef.current - 1 + options.length) % options.length,
      );
      return;
    }

    if (key.downArrow || key.rightArrow || key.tab) {
      selectIndex(
        options.length === 0
          ? 0
          : (selectedIndexRef.current + 1) % options.length,
      );
      return;
    }

    if (key.pageUp) {
      selectPagedIndex(-SELECT_ONE_PAGE_SIZE);
      return;
    }

    if (key.pageDown) {
      selectPagedIndex(SELECT_ONE_PAGE_SIZE);
      return;
    }

    if (key.escape) {
      setPending(true);
      void client
        .respondInteraction(interaction.interactionId, {
          kind: "cancelled",
          reason: "user-cancelled",
        })
        .catch((caught: unknown) => {
          setError(formatError(caught));
          setPending(false);
        });
      return;
    }

    if (key.return && options.length > 0) {
      void client
        .respondInteraction(interaction.interactionId, {
          choiceId: options[selectedIndexRef.current % options.length].id,
          kind: "accepted",
        })
        .catch((caught: unknown) => {
          setError(formatError(caught));
          setPending(false);
        });
      setPending(true);
    }
  });

  return (
    <Box flexDirection="column">
      <Text color={theme.status.warning}>
        {title}: {interaction.title ?? "Select one"}
      </Text>
      {oldDaemon && options.some((o) => o.id === "default") ? (
        <Text>Update the daemon to use Auto-review</Text>
      ) : null}
      {options.map((option, index) => (
        <Text key={option.id}>
          {index === selectedIndex ? ">" : " "} {String(index + 1)}.{" "}
          <Text
            color={
              interaction.subject === "permission" &&
              option.id === "auto-review"
                ? theme.status.review
                : undefined
            }
          >
            {option.label}
          </Text>
        </Text>
      ))}
      {options.length === 0 ? <Text dimColor>No options</Text> : null}
      {pending ? <Text dimColor>sending...</Text> : null}
      {error === null ? null : <Text color={theme.status.error}>{error}</Text>}
    </Box>
  );
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "Interaction failed";
}
