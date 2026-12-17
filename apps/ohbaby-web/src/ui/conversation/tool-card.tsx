import {
  ChevronRight,
  FilePen,
  FileText,
  Globe,
  LoaderCircle,
  type LucideIcon,
  Search,
  SquareTerminal,
  TriangleAlert,
  Wrench,
} from "lucide-react";
import type {
  UiMessagePart,
  UiToolCall,
  UiToolExecution,
  UiToolResult,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useContext, useState } from "react";
import { ConversationPresentation } from "./ConversationPresentation.js";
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

export function ToolCard(props: {
  readonly call: UiToolCall;
  readonly result: UiToolResult | undefined;
}): ReactElement {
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
  const failed =
    props.call.status === "failed" ||
    props.result?.error !== undefined ||
    abnormal !== undefined;

  return (
    <ToolPanel
      execution={execution}
      duration={duration}
      abnormal={abnormal ?? (failed ? "error" : undefined)}
      accent={failed ? "red" : toolAccent(props.call.name)}
      input={JSON.stringify(props.call.input, null, 2)}
      onToggle={() => {
        tools?.set(toolKey, !open);
        setOpen((value) => !value);
      }}
      open={open}
      output={props.result === undefined ? undefined : resultBody(props.result)}
      summary={toolSummary(props.call.input)}
      title={props.call.name.trim() ? props.call.name : "(Unnamed tool)"}
    />
  );
}

export function OrphanToolResultCard(props: {
  readonly result: UiToolResult;
}): ReactElement {
  const [localOpen, setOpen] = useState(false);
  const { tools } = useContext(ConversationPresentation);
  const toolKey = props.result.callId;
  const open = tools ? (tools.get(toolKey) ?? false) : localOpen;
  const execution = props.result.execution;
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
      duration={duration}
      accent={
        props.result.error === undefined &&
        (execution?.outcome === undefined || execution.outcome === "success")
          ? "green"
          : "red"
      }
      onToggle={() => {
        tools?.set(toolKey, !open);
        setOpen((value) => !value);
      }}
      open={open}
      output={resultBody(props.result)}
      summary="result"
      title="tool result"
    />
  );
}

function ToolPanel(props: {
  readonly execution?: UiToolExecution;
  readonly duration?: string;
  readonly abnormal?: string;
  readonly accent: "blue" | "gold" | "green" | "red";
  readonly input?: string;
  readonly onToggle: () => void;
  readonly open: boolean;
  readonly output?: string;
  readonly summary: string;
  readonly title: string;
}): ReactElement {
  const executing =
    props.execution?.phase === "executing" &&
    props.execution.endedAt === undefined;
  const Icon = props.abnormal ? TriangleAlert : toolIcon(props.title);
  return (
    <div className={`ohb-tool-panel ohb-tool-${props.accent}`}>
      <button
        aria-expanded={props.open}
        aria-label={`${props.title}${props.abnormal ? ` · ${props.abnormal}` : ""}`}
        onClick={props.onToggle}
        type="button"
      >
        {executing ? (
          <LoaderCircle
            aria-hidden="true"
            className="ohb-tool-icon ohb-tool-spinner"
            size={14}
          />
        ) : (
          <Icon aria-hidden="true" className="ohb-tool-icon" size={14} />
        )}
        <span
          className={`ohb-tool-name${executing ? " ohb-tool-executing" : ""}`}
        >
          {props.title}
        </span>
        {props.duration !== undefined ? (
          <span className="ohb-tool-duration">{props.duration}</span>
        ) : null}
        <span className="ohb-tool-summary">{props.summary}</span>
        <ChevronRight
          aria-hidden="true"
          className={`ohb-tool-chevron ${props.open ? "ohb-chevron-open" : ""}`}
          size={14}
        />
      </button>
      {isAutoReviewing(props.execution) ? (
        <div className="ohb-tool-review" role="status">
          <span>{AUTO_REVIEWING_LABEL}</span>
        </div>
      ) : !props.open && props.execution?.review?.status === "denied" ? (
        <div
          className="ohb-tool-review ohb-tool-denied"
          title={props.execution.review.reason}
        >
          {props.execution.review.reason ?? "Auto-review denied this action"}
        </div>
      ) : null}
      {props.open &&
      (props.input !== undefined || props.output !== undefined) ? (
        <div className="ohb-tool-details">
          {props.execution ? (
            <section>
              <span>Execution</span>
              <pre>{JSON.stringify(props.execution, null, 2)}</pre>
            </section>
          ) : null}
          {props.input !== undefined ? (
            <section className="ohb-tool-input">
              <span>Input</span>
              <pre>{props.input}</pre>
            </section>
          ) : null}
          {props.output !== undefined ? (
            <section className="ohb-tool-output">
              <span>Output</span>
              <pre>{props.output}</pre>
            </section>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const AUTO_REVIEWING_LABEL = "Auto-reviewing…";

/** Only the current round, before the call runs; a verdict removes the line. */
function isAutoReviewing(execution: UiToolExecution | undefined): boolean {
  return (
    execution?.phase === "preparing" && execution.review?.status === "reviewing"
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

/** One neutral icon per kind of tool, so rows scan without colour. */
function toolIcon(name: string): LucideIcon {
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

function toolSummary(input: Record<string, unknown>): string {
  for (const key of ["command", "file_path", "path", "query", "prompt"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") {
      return truncate(value.replaceAll(/\s+/g, " ").trim(), 120);
    }
  }
  for (const [key, value] of Object.entries(input)) {
    const rendered = typeof value === "string" ? value : JSON.stringify(value);
    return truncate(`${key}: ${rendered}`, 120);
  }
  return "";
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}
