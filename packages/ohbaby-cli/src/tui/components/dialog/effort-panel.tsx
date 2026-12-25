import { Box, Text, useInput } from "ink";
import type {
  CoreAPI,
  UiReasoningCapabilityView,
  UiReasoningConfig,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../theme/index.js";

interface EffortChoice {
  readonly label: string;
  readonly reasoning: { readonly effort: string };
}

export interface EffortPanelProps {
  readonly client: CoreAPI;
  readonly sessionId: string | null;
  /** A draft's `/models` choice; its levels apply until the chat exists. */
  readonly draftModelEntryId?: string | null;
  readonly pendingReasoning: UiReasoningConfig | null;
  readonly sessionReasoning?: UiReasoningConfig | null;
  readonly onSelect: (reasoning: UiReasoningConfig) => Promise<void>;
  readonly onClose: () => void;
}

function choicesFor(view: UiReasoningCapabilityView): readonly EffortChoice[] {
  if (
    view.status !== "identified" ||
    view.mode !== "effort" ||
    view.default?.enabled === false
  )
    return [];
  return view.efforts.map((effort) => ({
    label: effort,
    reasoning: { effort },
  }));
}

export function EffortPanel({
  client,
  sessionId,
  draftModelEntryId = null,
  pendingReasoning,
  sessionReasoning,
  onSelect,
  onClose,
}: EffortPanelProps): ReactElement {
  const theme = useTheme();
  const [notice, setNotice] = useState<string | undefined>();
  const [canTurnOnInConnect, setCanTurnOnInConnect] = useState(false);
  const [view, setView] = useState<UiReasoningCapabilityView | null>(null);
  const [current, setCurrent] = useState<UiReasoningConfig | null>(
    pendingReasoning,
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedIndexRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const choices = view ? choicesFor(view) : [];

  useEffect(() => {
    let cancelled = false;
    let generation = 0;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = (): void => {
      const request = ++generation;
      void client
        .getCurrentModel(
          sessionId
            ? { sessionId }
            : draftModelEntryId
              ? { modelEntryId: draftModelEntryId }
              : undefined,
        )
        .then((model) => {
          if (cancelled || request !== generation) return;
          const capability = model?.reasoning ?? {
            status: "unknown" as const,
            efforts: [],
          };
          const preference = sessionId
            ? (sessionReasoning ?? null)
            : pendingReasoning;
          const effort = preference?.effort ?? capability.default?.effort;
          const options = choicesFor(capability);
          const index = options.findIndex(
            (option) => option.reasoning.effort === effort,
          );
          setView(capability);
          setCanTurnOnInConnect(model?.source === "default");
          if (
            model?.source === "explicit" &&
            capability.default?.enabled === false
          ) {
            void client.getCurrentModel().then(
              (active) => {
                if (!cancelled && request === generation)
                  setCanTurnOnInConnect(active?.id === model.id);
              },
              () => undefined,
            );
          }
          setNotice(model?.reasoningNotice);
          setCurrent(preference);
          selectedIndexRef.current = Math.max(0, index);
          setSelectedIndex(selectedIndexRef.current);
          setError(null);
          if (capability.status === "detecting")
            refreshTimer = setTimeout(refresh, 250);
        })
        .catch((caught: unknown) => {
          if (!cancelled && request === generation)
            setError(caught instanceof Error ? caught.message : String(caught));
        });
    };
    refresh();
    return (): void => {
      cancelled = true;
      generation++;
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [
    client,
    sessionId,
    draftModelEntryId,
    pendingReasoning,
    sessionReasoning,
  ]);

  useInput((_value, key) => {
    if (key.shift && (key.pageUp || key.pageDown || key.home || key.end))
      return;
    if (key.escape) {
      onClose();
      return;
    }
    if (saving || choices.length === 0) return;
    if (key.downArrow || key.pageDown) {
      selectedIndexRef.current = Math.min(
        selectedIndexRef.current + 1,
        choices.length - 1,
      );
      setSelectedIndex(selectedIndexRef.current);
      return;
    }
    if (key.upArrow || key.pageUp) {
      selectedIndexRef.current = Math.max(selectedIndexRef.current - 1, 0);
      setSelectedIndex(selectedIndexRef.current);
      return;
    }
    if (key.return) {
      const choice = choices[selectedIndexRef.current];
      setSaving(true);
      setError(null);
      void onSelect(choice.reasoning)
        .then(onClose)
        .catch((caught: unknown) => {
          setError(caught instanceof Error ? caught.message : String(caught));
        })
        .finally(() => {
          setSaving(false);
        });
    }
  });

  return (
    <Box flexDirection="column">
      {(view === null || view.status === "detecting") && error === null ? (
        <Text dimColor>Loading reasoning options...</Text>
      ) : null}
      {view?.status === "unknown" ? (
        <Text dimColor>
          Reasoning levels not detected. Save this model again in /connect to
          retry.
        </Text>
      ) : null}
      {view?.default?.enabled === false ? (
        <Text dimColor>
          Thinking is off for this model.
          {canTurnOnInConnect ? " Turn it on in /connect." : ""}
        </Text>
      ) : view?.mode === "binary" ||
        (view?.status === "identified" && choices.length === 0) ? (
        <Text dimColor>No reasoning levels for this model.</Text>
      ) : null}
      {choices.map((choice, index) => (
        <Text
          key={choice.label}
          color={index === selectedIndex ? theme.status.accent : undefined}
        >
          {index === selectedIndex ? "> " : "  "}
          {choice.label}
          {current?.effort === choice.reasoning.effort ? " (saved)" : ""}
        </Text>
      ))}
      {choices.length > 0 ? (
        <Text dimColor>
          ↑↓ select · Enter save · Esc close{saving ? " · Saving..." : ""}
        </Text>
      ) : null}
      {view?.reason ? (
        <Text color={theme.status.warning}>{view.reason}</Text>
      ) : null}
      {notice === "unsupported-anthropic-effort-cleared" ? (
        <Text color={theme.status.warning}>
          Reasoning Effort: unsupported Anthropic preference cleared.
        </Text>
      ) : null}
      {error ? <Text color={theme.status.error}>{error}</Text> : null}
    </Box>
  );
}
