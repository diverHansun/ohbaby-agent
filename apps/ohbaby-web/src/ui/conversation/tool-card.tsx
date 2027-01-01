import { useI18n } from "../../i18n/index.js";
import {
  ChevronRight,
  FilePen,
  FileText,
  Globe,
  type LucideIcon,
  Search,
  SquareTerminal,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import {
  isToolStoppedByUser,
  type UiMessagePart,
  type UiToolCall,
  type UiToolExecution,
  type UiToolResult,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useContext, useState } from "react";
import { ConversationPresentation } from "./ConversationPresentation.js";
import {
  toolEnded,
  toolKind,
  toolLabel,
  toolSummary,
  type ToolKind,
} from "./tool-kinds.js";
import { useExecutionDuration } from "./use-execution-duration.js";

export type PairedToolPart =
  | {
      readonly kind: "part";
      readonly part: UiMessagePart;
      readonly sourceIndex: number;
    }
  | {
      readonly call: UiToolCall;
      readonly kind: "tool";
      readonly result: UiToolResult | undefined;
      readonly sourceIndex: number;
    }
  | {
      readonly kind: "orphan-result";
      readonly result: UiToolResult;
      readonly sourceIndex: number;
    };

export function pairToolParts(
  parts: readonly UiMessagePart[],
): readonly PairedToolPart[] {
  const calls = new Set(
    parts.flatMap((part) => (part.type === "tool-call" ? [part.call.id] : [])),
  );
  const resultByCallId = new Map<string, UiToolResult>();
  for (const part of parts) {
    if (
      part.type === "tool-result" &&
      !resultByCallId.has(part.result.callId)
    ) {
      resultByCallId.set(part.result.callId, part.result);
    }
  }

  return parts.flatMap((part, sourceIndex): PairedToolPart[] => {
    if (part.type === "tool-call") {
      return [
        {
          call: part.call,
          kind: "tool",
          result: resultByCallId.get(part.call.id),
          sourceIndex,
        },
      ];
    }
    if (part.type === "tool-result") {
      return calls.has(part.result.callId)
        ? []
        : [{ kind: "orphan-result", result: part.result, sourceIndex }];
    }
    return [{ kind: "part", part, sourceIndex }];
  });
}

/** A call the user stopped or declined did not fail (`isToolStoppedByUser`). */
export function toolFailed(
  call: UiToolCall | undefined,
  result: UiToolResult | undefined,
): boolean {
  if (isToolStoppedByUser(call, result)) return false;
  const outcome = (result?.execution ?? call?.execution)?.outcome;
  return (
    call?.status === "failed" ||
    result?.error !== undefined ||
    (outcome !== undefined && outcome !== "success")
  );
}

/** How a card sits in a group of tool calls (activity-groups.ts). */
export interface ToolCardPlacement {
  readonly className?: string;
  readonly hidden?: boolean;
  readonly memberKey?: string;
  readonly sshPromptCallId?: string;
  readonly onOpenChange?: (open: boolean) => void;
}

export function ToolCard(props: {
  readonly call: UiToolCall;
  readonly placement?: ToolCardPlacement;
  readonly result: UiToolResult | undefined;
}): ReactElement {
  const { t } = useI18n();
  const ended = toolEnded(props.call, props.result);
  const [localOpen, setOpen] = useState(false);
  const { tools } = useContext(ConversationPresentation);
  const toolKey = props.call.id;
  const open = tools ? (tools.get(toolKey) ?? false) : localOpen;
  const execution = props.result?.execution ?? props.call.execution;
  const duration = useExecutionDuration(
    props.call.id,
    execution?.executionStartedAt,
    execution?.endedAt,
  );
  const abnormal =
    execution?.outcome && execution.outcome !== "success"
      ? execution.outcome
      : undefined;
  const failed = toolFailed(props.call, props.result);

  return (
    <ToolPanel
      execution={execution}
      duration={duration}
      abnormal={abnormal ?? (failed ? "error" : undefined)}
      failed={failed}
      accent={failed ? "red" : toolAccent(props.call.name)}
      input={JSON.stringify(props.call.input, null, 2)}
      onToggle={() => {
        tools?.set(toolKey, !open);
        setOpen((value) => !value);
        props.placement?.onOpenChange?.(!open);
      }}
      placement={props.placement}
      open={open}
      result={props.result}
      summary={toolSummary(props.call.input)}
      name={props.call.name}
      title={
        // It has not started, so neither tense fits.
        !ended && props.call.execution?.phase === "awaiting-approval"
          ? t("conversation.tool.pending")
          : toolLabel(props.call.name, !ended)
      }
    />
  );
}

export function OrphanToolResultCard(props: {
  readonly placement?: ToolCardPlacement;
  readonly result: UiToolResult;
}): ReactElement {
  const { t } = useI18n();
  const [localOpen, setOpen] = useState(false);
  const { tools } = useContext(ConversationPresentation);
  const toolKey = props.result.callId;
  const open = tools ? (tools.get(toolKey) ?? false) : localOpen;
  const execution = props.result.execution;
  const failed = toolFailed(undefined, props.result);
  const duration = useExecutionDuration(
    toolKey,
    execution?.executionStartedAt,
    execution?.endedAt,
  );
  return (
    <ToolPanel
      execution={execution}
      abnormal={
        execution?.outcome && execution.outcome !== "success"
          ? execution.outcome
          : props.result.error !== undefined
            ? "error"
            : undefined
      }
      failed={failed}
      duration={duration}
      accent={failed ? "red" : "green"}
      onToggle={() => {
        tools?.set(toolKey, !open);
        setOpen((value) => !value);
        props.placement?.onOpenChange?.(!open);
      }}
      placement={props.placement}
      open={open}
      result={props.result}
      summary={t("conversation.result")}
      name=""
      title={t("conversation.toolResult")}
    />
  );
}

export function shellCleanupUnknown(
  name: string | undefined,
  result?: UiToolResult,
  execution?: UiToolExecution,
): boolean {
  const shell = result?.details?.kind === "bash" ? result.details : undefined;
  return (
    (shell !== undefined || name === "bash") &&
    (shell?.cleanup ?? result?.execution?.cleanup ?? execution?.cleanup) ===
      "unconfirmed"
  );
}

export function toolLimits(
  results: readonly (UiToolResult | undefined)[],
  t: ReturnType<typeof useI18n>["t"],
): string {
  const details = results.map((r) => r?.details);
  return [
    details.some((d) => d?.kind === "search" && d.scanComplete === false) &&
      t("conversation.partialScan"),
    details.some((d) =>
      d?.kind === "search" ? d.displayLimited : d?.kind === "read" && d.hasMore,
    ) && t("conversation.outputTruncated"),
  ]
    .filter(Boolean)
    .join(" · ");
}

function ToolPanel(props: {
  readonly execution?: UiToolExecution;
  readonly duration?: string;
  readonly abnormal?: Exclude<UiToolExecution["outcome"], "success">;
  readonly failed: boolean;
  readonly accent: "blue" | "gold" | "green" | "red";
  readonly input?: string;
  readonly onToggle: () => void;
  readonly open: boolean;
  readonly result?: UiToolResult;
  readonly placement?: ToolCardPlacement;
  readonly summary: string;
  /** The tool's own name, for its icon and for anyone who needs it. */
  readonly name: string;
  readonly title: string;
}): ReactElement {
  const { t } = useI18n();
  const { result } = props;
  const limits = toolLimits([result], t);
  const shell = result?.details?.kind === "bash" ? result.details : undefined;
  const cleanup = shell?.cleanup ?? props.execution?.cleanup;
  const execution = shell
    ? { ...props.execution, ...shell, cleanup }
    : props.execution;
  const reason =
    props.execution?.review?.status === "denied"
      ? (props.execution.review.reason ?? t("conversation.denied"))
      : result?.hasErrorSummary &&
          result.callId !== props.placement?.sshPromptCallId
        ? result.error?.split("\n", 1)[0]
        : undefined;
  const Icon = props.failed ? TriangleAlert : toolIcon(props.name);
  const outcome =
    props.abnormal &&
    t(
      `conversation.${props.abnormal === "cancelled" ? "stopped" : props.abnormal}`,
    );
  return (
    <div
      className={`ohb-tool-panel ohb-tool-${props.accent}${props.placement?.className ?? ""}`}
      data-activity-member={props.placement?.memberKey}
      hidden={props.placement?.hidden}
    >
      <button
        aria-expanded={props.open}
        aria-label={`${props.title}${outcome ? ` · ${outcome}` : ""}`}
        onClick={props.onToggle}
        type="button"
      >
        <Icon aria-hidden="true" className="ohb-tool-icon" size={14} />
        <span className="ohb-tool-name" title={props.name || undefined}>
          {props.title}
        </span>
        <span className="ohb-tool-summary">{props.summary}</span>
        {/* A failure has its colour and icon; a stop only has this word. */}
        {outcome && !props.failed ? (
          <span className="ohb-tool-duration">{outcome}</span>
        ) : null}
        {/* Under a second there is nothing to tell. */}
        {props.duration === undefined || props.duration === "0s" ? null : (
          <span className="ohb-tool-duration">{props.duration}</span>
        )}
        <ChevronRight
          aria-hidden="true"
          className={`ohb-tool-chevron ${props.open ? "ohb-chevron-open" : ""}`}
          size={14}
        />
      </button>
      {!props.open && reason ? (
        <div className="ohb-tool-denied" title={reason}>
          {reason}
        </div>
      ) : null}
      {limits ? <div className="ohb-tool-limits">{limits}</div> : null}
      {shellCleanupUnknown(props.name, result, props.execution) ? (
        <div className="ohb-tool-denied">{t("panel.tasks.cleanupUnknown")}</div>
      ) : null}
      {props.open && (props.input !== undefined || result !== undefined) ? (
        <div className="ohb-tool-details">
          {execution ? (
            <section>
              <span>Execution</span>
              <pre>{JSON.stringify(execution, null, 2)}</pre>
            </section>
          ) : null}
          {props.input !== undefined ? (
            <section className="ohb-tool-input">
              <span>Input</span>
              <pre>{props.input}</pre>
            </section>
          ) : null}
          {result !== undefined ? (
            <section className="ohb-tool-output">
              <span>Output</span>
              <pre>{resultBody(result)}</pre>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function resultBody(result: UiToolResult): string {
  const output = result.output.trim();
  const error = result.error?.trim() ?? "";
  if (output === "") {
    return error;
  }
  if (error === "" || output.includes(error)) {
    return result.output;
  }
  return `${result.output}\n\nError: ${error}`;
}

const KIND_ICONS: Readonly<Record<Exclude<ToolKind, "other">, LucideIcon>> = {
  command: SquareTerminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  webFetch: Globe,
  webSearch: Globe,
};

/** One neutral icon per kind of tool, so rows scan without colour. */
export function toolIcon(name: string): LucideIcon {
  const kind = toolKind(name);
  if (kind !== "other") return KIND_ICONS[kind];
  const lowered = name.toLowerCase();
  if (/bash|shell|exec|command|terminal/u.test(lowered)) return SquareTerminal;
  if (/edit|write|patch|apply/u.test(lowered)) return FilePen;
  if (/grep|glob|search|find|list/u.test(lowered)) return Search;
  if (/web|fetch|http|url/u.test(lowered)) return Globe;
  if (/read|view|open|cat/u.test(lowered)) return FileText;
  return Wrench;
}

function toolAccent(name: string): "blue" | "gold" | "green" {
  const lowered = name.toLowerCase();
  if (lowered.includes("read")) {
    return "gold";
  }
  if (lowered.includes("edit") || lowered.includes("write")) {
    return "green";
  }
  return "blue";
}
