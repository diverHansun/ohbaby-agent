import { Box, Text, useInput } from "ink";
import {
  REWIND_FILES_CONFLICT_ERROR_CODE,
  sessionActionErrorText,
  type UiPreviewRewindResult,
  type UiPromptSubmission,
} from "ohbaby-sdk";
import { useState, type ReactElement } from "react";
import { useTuiLayout } from "../../layout/context.js";
import { useTheme } from "../../theme/index.js";
import { OverlayCard } from "../dialog/overlay-card.js";
import { fileChangeSummary, firstLine } from "./rewind-model.js";

type Step = "list" | "preview" | "confirm" | "files" | "overwrite" | "busy";
interface FileChoice {
  readonly files: "restore" | "force";
  readonly planHash: string;
}

/**
 * `/rewind` (frontend design §5.2): the newest prompt on top. The row under
 * the cursor and every newer row above it are what goes, so they are dimmed.
 */
export function RewindPanel(props: {
  /** Newest first. */
  readonly prompts: readonly UiPromptSubmission[];
  /** False while an approval or question dialog owns the keyboard. */
  readonly active: boolean;
  readonly running: boolean;
  readonly confirmation: (turns: number, changedFileCount: number) => string;
  readonly onPreview: (
    promptId: string,
  ) => Promise<UiPreviewRewindResult | undefined>;
  readonly onConfirm: (promptId: string, choice?: FileChoice) => Promise<void>;
  readonly checkingUndo?: boolean;
  readonly onUndo?: () => Promise<void>;
  readonly onClose: () => void;
}): ReactElement {
  const theme = useTheme();
  const layout = useTuiLayout();
  // Follow the prompt, not its row: a queued prompt that starts while this
  // list is open adds a row on top and must not move the target.
  const { prompts, onUndo } = props;
  const [selectedId, setSelectedId] = useState<string | null>(
    prompts[0]?.promptId ?? null,
  );
  const [step, setStep] = useState<Step>("list");
  const [preview, setPreview] = useState<UiPreviewRewindResult>();
  const [error, setError] = useState("");
  const found = prompts.findIndex((prompt) => prompt.promptId === selectedId);
  // Undo sits above the newest prompt. Its check can finish after navigation.
  const index =
    onUndo && (selectedId === null || !prompts.length)
      ? -1
      : Math.max(0, found);
  const selected = index < 0 ? undefined : prompts.at(index);
  const count = preview?.changedFileCount ?? 0;
  // Never apply one prompt's preview to a different target.
  if (
    found < 0 &&
    (step === "confirm" || step === "files" || step === "overwrite")
  )
    setStep("list");

  function failed(caught: unknown, notice = ""): void {
    setError(
      [notice, sessionActionErrorText("rewind", caught)]
        .filter(Boolean)
        .join(" "),
    );
    setStep("list");
  }

  async function loadPreview(promptId: string, retry = false): Promise<void> {
    let notice = retry ? "Files or turns changed." : "";
    if (retry && props.running)
      notice += " Any running tasks in these turns were stopped.";
    setStep("preview");
    setSelectedId(promptId);
    setError(notice);
    try {
      const next = await props.onPreview(promptId);
      setPreview(next);
      setStep(retry && next?.changedFileCount ? "files" : "confirm");
    } catch (caught) {
      failed(caught, notice);
    }
  }

  async function rewind(promptId: string, choice?: FileChoice): Promise<void> {
    setStep("busy");
    setError("");
    try {
      await props.onConfirm(promptId, choice);
    } catch (caught) {
      if (
        choice &&
        typeof caught === "object" &&
        caught !== null &&
        "code" in caught &&
        caught.code === REWIND_FILES_CONFLICT_ERROR_CODE
      ) {
        await loadPreview(promptId, true);
      } else failed(caught);
    }
  }

  useInput(
    (value, key) => {
      if (step === "busy") return;
      if (key.escape) {
        props.onClose();
        return;
      }
      if (step === "list") {
        if (key.upArrow || key.downArrow) {
          const next = Math.max(
            onUndo ? -1 : 0,
            Math.min(prompts.length - 1, index + (key.upArrow ? -1 : 1)),
          );
          setSelectedId(prompts[next]?.promptId ?? null);
        } else if (key.return) {
          if (selected) void loadPreview(selected.promptId);
          else if (onUndo) {
            setStep("busy");
            setError("");
            void onUndo().catch(failed);
          }
        }
        return;
      }
      if (!selected || step === "preview") return;
      const { promptId } = selected;
      if (step === "confirm") {
        if (!key.return) return;
        if (count > 0) setStep("files");
        else void rewind(promptId);
        return;
      }
      if (key.return || value.toLowerCase() === "n") {
        void rewind(promptId);
      } else if (value.toLowerCase() === "y" && preview) {
        if (
          step === "files" &&
          (preview.conflicts.length || preview.unavailable.length)
        )
          setStep("overwrite");
        else
          void rewind(promptId, {
            files: step === "files" ? "restore" : "force",
            planHash: preview.planHash,
          });
      }
    },
    { isActive: props.active },
  );
  const errorLine = error ? (
    <Text color={theme.status.error}>{error}</Text>
  ) : null;
  const remote = preview?.remoteWrites;
  const remoteLine = remote ? (
    <Text color={theme.status.warning}>
      {remote.retained
        ? "Remote changes are kept."
        : "Remote files stay as they are."}
      {remote.pending === 1
        ? " One remote write is unconfirmed."
        : remote.pending > 1
          ? ` ${String(remote.pending)} remote writes are unconfirmed.`
          : ""}
    </Text>
  ) : null;
  if (step === "overwrite" && preview) {
    return (
      <Box flexDirection="column">
        <OverlayCard
          title="Affected files"
          compact
          scrollable={props.active}
          bodyRows={Math.max(1, layout.rows - 8)}
        >
          {preview.conflicts.map(({ path, reason }) => (
            <Text key={path}>
              {path} ({reason})
            </Text>
          ))}
          {preview.unavailable.map(({ path, reason }) => (
            <Text key={path}>
              {path} ({reason}, will be skipped)
            </Text>
          ))}
        </OverlayCard>
        {errorLine}
        {remoteLine}
        <Text color={theme.status.warning}>
          {remote
            ? "Overwrite local files anyway? (y/N)"
            : "Overwrite anyway? (y/N)"}
        </Text>
      </Box>
    );
  }
  const width = Math.max(20, layout.contentWidth);
  const rule = "─".repeat(width);
  const rows = Math.max(3, layout.rows - 8);
  const start = Math.max(0, Math.min(index - rows + 1, prompts.length - rows));
  return (
    <Box flexDirection="column" width={width}>
      <Box justifyContent="space-between">
        <Text bold color={theme.status.accent}>
          Rewind to…
        </Text>
        <Text color={theme.text.dim}>
          {step === "list"
            ? "↑↓ navigate · Enter select · Esc cancel"
            : "Esc cancel"}
        </Text>
      </Box>
      <Text color={theme.text.dim}>{rule}</Text>
      {onUndo ? (
        <Text color={theme.status.accent}>
          {index === -1 ? "› " : "  "}Undo revert
        </Text>
      ) : null}
      {prompts.length === 0 && !onUndo ? (
        <Text color={theme.text.dim}>
          {props.checkingUndo ? "Checking Undo…" : "Nothing to rewind yet."}
        </Text>
      ) : (
        prompts.slice(start, start + rows).map((prompt, offset) => {
          const row = start + offset;
          const time = new Date(prompt.createdAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          });
          return (
            <Box key={prompt.promptId} justifyContent="space-between">
              <Text
                wrap="truncate-end"
                color={row <= index ? theme.text.dim : undefined}
              >
                {row === index ? "› " : "  "}
                {firstLine(prompt.text) || "(image)"}
              </Text>
              <Text color={theme.text.dim}> {time}</Text>
            </Box>
          );
        })
      )}
      <Text color={theme.text.dim}>{rule}</Text>
      {errorLine}
      {step === "confirm" || step === "files" ? remoteLine : null}
      {step === "busy" ? (
        <Text color={theme.text.dim}>Rewinding…</Text>
      ) : step === "preview" ? (
        <Text color={theme.text.dim}>Checking files…</Text>
      ) : step === "confirm" ? (
        <Text color={theme.status.warning}>
          {props.confirmation(index + 1, count)}
        </Text>
      ) : step === "files" ? (
        <Text color={theme.status.warning}>
          {remote
            ? `Also rewind ${String(count)} local ${count === 1 ? "file" : "files"}? (y/N)`
            : `${fileChangeSummary(count)} Also rewind file changes? (y/N)`}
        </Text>
      ) : null}
    </Box>
  );
}
