import { ChevronRight, X } from "lucide-react";
import type {
  UiContextOccupancyComposition,
  UiContextWindowUsage,
} from "ohbaby-sdk";
import type { ReactElement } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

interface UsageItem {
  readonly label: string;
  readonly tokens: number;
}

interface CompositionRow extends UsageItem {
  readonly color: string;
  readonly children?: readonly UsageItem[];
}

export function ContextUsageControl(props: {
  /** Asks for a fresh reading when the detail is opened without one. */
  readonly onRequestUsage?: () => void;
  readonly sessionId: string | null;
  readonly usage: UiContextWindowUsage | null;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const tooltipId = useId();
  const dialogId = useId();
  const usage = props.usage;

  useLayoutEffect(() => {
    setOpen(false);
  }, [props.sessionId]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !rootRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return (): void => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const percent = usage
    ? formatShare(usage.currentTokens, usage.contextWindowTokens)
    : null;
  // The ring is blue, and turns warning orange at 70%; colour only, no badge.
  const level = usage && usage.contextWindowRatio >= 0.7 ? " is-warning" : "";
  const circumference = 2 * Math.PI * 6;
  const progress = usage
    ? clamp01(usage.contextWindowRatio) * circumference
    : null;
  const ariaLabel = usage
    ? `${String(percent)} context used, approximately ${formatTokens(
        usage.currentTokens,
      )} of ${formatTokens(usage.contextWindowTokens)} tokens`
    : "Context usage unavailable";

  return (
    <div
      className={`ohb-context-usage-control${open ? " is-open" : ""}${usage ? "" : " is-unavailable"}${level}`}
      ref={rootRef}
    >
      <button
        aria-controls={open ? dialogId : undefined}
        aria-describedby={open ? undefined : tooltipId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        className="ohb-context-ring-button"
        onClick={() => {
          if (!open && !usage) props.onRequestUsage?.();
          setOpen(!open);
        }}
        type="button"
      >
        <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16">
          <circle className="ohb-context-ring-track" cx="8" cy="8" r="6" />
          {progress === null ? null : (
            <circle
              className="ohb-context-ring-progress"
              cx="8"
              cy="8"
              r="6"
              strokeDasharray={`${String(progress)} ${String(circumference)}`}
            />
          )}
        </svg>
      </button>
      {!open ? (
        <div className="ohb-context-tooltip" id={tooltipId} role="tooltip">
          {usage ? (
            <>
              <strong>{percent} context used</strong>
              <span>
                ~{formatTokens(usage.currentTokens)} /{" "}
                {formatTokens(usage.contextWindowTokens)} tokens
              </span>
            </>
          ) : (
            <strong>Context usage unavailable</strong>
          )}
        </div>
      ) : null}
      {open ? (
        <div
          aria-label="Context Usage"
          className="ohb-context-popover"
          id={dialogId}
          role="dialog"
        >
          <div className="ohb-context-popover-header">
            <h2>Context Usage</h2>
            <button
              aria-label="Close context usage"
              onClick={() => {
                setOpen(false);
              }}
              type="button"
            >
              <X aria-hidden="true" size={14} />
            </button>
          </div>
          {usage ? (
            <ContextUsageDetails usage={usage} />
          ) : (
            <p className="ohb-context-unavailable-copy">
              Usage data is not available yet.
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function ContextUsageDetails(props: {
  readonly usage: UiContextWindowUsage;
}): ReactElement {
  const usage = props.usage;
  const windowTokens = usage.contextWindowTokens;
  const rows = usage.composition ? compositionRows(usage.composition) : [];
  const segments: readonly CompositionRow[] =
    rows.length > 0
      ? rows
      : [
          {
            color: "var(--chart-5)",
            label: "Used",
            tokens: usage.currentTokens,
          },
        ];
  // Segments are drawn against the whole window; past it, they fill the bar.
  const barTokens = Math.max(windowTokens, sumTokens(segments));
  const budget = budgetItems(usage);

  return (
    <div className="ohb-context-details">
      <div className="ohb-context-summary">
        <strong>{formatShare(usage.currentTokens, windowTokens)} used</strong>
        <span>
          ~{formatTokens(usage.currentTokens)} / {formatTokens(windowTokens)}{" "}
          tokens
        </span>
      </div>
      <div aria-hidden="true" className="ohb-context-stack">
        {segments.map((segment) => (
          <span
            className="ohb-context-stack-segment"
            key={segment.label}
            style={{
              backgroundColor: segment.color,
              width: `${String((segment.tokens / barTokens) * 100)}%`,
            }}
          />
        ))}
      </div>
      {rows.length > 0 ? (
        // Keyed by session so expanded rows never carry over to another chat.
        <div className="ohb-context-composition" key={usage.sessionId}>
          {rows.map((row) => (
            <CompositionRowView
              key={row.label}
              row={row}
              windowTokens={windowTokens}
            />
          ))}
        </div>
      ) : null}
      {budget.length > 0 ? (
        <div className="ohb-context-budget">
          {budget.map((item) => (
            <div className="ohb-context-composition-row" key={item.label}>
              <span className="ohb-context-composition-label">
                {item.label}
              </span>
              <UsageFigures tokens={item.tokens} windowTokens={windowTokens} />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CompositionRowView(props: {
  readonly row: CompositionRow;
  readonly windowTokens: number;
}): ReactElement {
  const { row, windowTokens } = props;
  const [expanded, setExpanded] = useState(false);
  const childrenId = useId();
  const children = (row.children ?? []).filter((child) => child.tokens > 0);
  const content = (
    <>
      <span
        aria-hidden="true"
        className="ohb-context-composition-swatch"
        style={{ backgroundColor: row.color }}
      />
      <span className="ohb-context-composition-label">
        {row.label}
        {children.length > 1 ? (
          <ChevronRight
            aria-hidden="true"
            className="ohb-context-composition-chevron"
            size={13}
          />
        ) : null}
      </span>
      <UsageFigures tokens={row.tokens} windowTokens={windowTokens} />
    </>
  );
  // One child would only repeat its parent, so it takes two to expand.
  if (children.length < 2) {
    return <div className="ohb-context-composition-row">{content}</div>;
  }
  return (
    <>
      <button
        aria-controls={expanded ? childrenId : undefined}
        aria-expanded={expanded}
        className="ohb-context-composition-row"
        onClick={() => {
          setExpanded(!expanded);
        }}
        type="button"
      >
        {content}
      </button>
      {expanded ? (
        <div className="ohb-context-composition-children" id={childrenId}>
          {children.map((child) => (
            <div className="ohb-context-composition-child" key={child.label}>
              <span className="ohb-context-composition-label">
                {child.label}
              </span>
              <span className="ohb-context-composition-tokens">
                {formatTokens(child.tokens)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function UsageFigures(props: {
  readonly tokens: number;
  readonly windowTokens: number;
}): ReactElement {
  return (
    <>
      <span className="ohb-context-composition-tokens">
        {formatTokens(props.tokens)}
      </span>
      <span className="ohb-context-composition-percent">
        {formatShare(props.tokens, props.windowTokens)}
      </span>
    </>
  );
}

/**
 * Non-empty categories in a fixed order, so each colour (`--chart-N` in
 * tokens.css) keeps its place. Older servers send no breakdown; their
 * conversation total then stays a single row.
 */
function compositionRows(
  composition: UiContextOccupancyComposition,
): readonly CompositionRow[] {
  const breakdown = composition.breakdown;
  const rows: readonly CompositionRow[] = [
    {
      color: "var(--chart-1)",
      label: "System prompt",
      tokens: composition["system-prompt"],
    },
    {
      color: "var(--chart-2)",
      label: "System tools",
      tokens: composition["builtin-tools"],
    },
    { color: "var(--chart-3)", label: "MCP tools", tokens: composition.mcp },
    { color: "var(--chart-4)", label: "Skills", tokens: composition.skills },
    ...(breakdown
      ? [
          {
            color: "var(--chart-9)",
            label: "System reminders",
            tokens: breakdown.systemReminders,
          },
          parentRow("Messages", "var(--chart-5)", [
            { label: "User", tokens: breakdown.messages.user },
            { label: "Assistant", tokens: breakdown.messages.assistant },
            {
              label: "Replayed reasoning",
              tokens: breakdown.messages.replayedReasoning,
            },
            {
              label: "User attachments",
              tokens: breakdown.messages.userAttachments,
            },
          ]),
          parentRow("Tool activity", "var(--chart-8)", [
            { label: "Tool calls", tokens: breakdown.toolActivity.toolCalls },
            {
              label: "Tool results",
              tokens: breakdown.toolActivity.toolResults,
            },
            {
              label: "Tool attachments",
              tokens: breakdown.toolActivity.toolAttachments,
            },
            {
              label: "Background results",
              tokens: breakdown.toolActivity.backgroundResults,
            },
          ]),
        ]
      : [
          {
            color: "var(--chart-5)",
            label: "Conversation",
            tokens: composition.conversation,
          },
        ]),
    {
      color: "var(--chart-7)",
      label: "Subagent exchanges",
      tokens: composition["subagent-exchanges"],
    },
    {
      color: "var(--chart-6)",
      label: "Summarized conversation",
      tokens: composition["summarized-conversation"],
    },
  ];
  return rows.filter((row) => row.tokens > 0);
}

function parentRow(
  label: string,
  color: string,
  children: readonly UsageItem[],
): CompositionRow {
  return { children, color, label, tokens: sumTokens(children) };
}

function budgetItems(usage: UiContextWindowUsage): readonly UsageItem[] {
  const { reservedOutputTokens, safetyMarginTokens } = usage;
  if (reservedOutputTokens === undefined || safetyMarginTokens === undefined) {
    return [];
  }
  const reserved = reservedOutputTokens + safetyMarginTokens;
  return [
    { label: "Reserved", tokens: reserved },
    {
      label: "Input budget left",
      tokens: Math.max(
        0,
        usage.contextWindowTokens - reserved - usage.currentTokens,
      ),
    },
  ];
}

function sumTokens(items: readonly UsageItem[]): number {
  return items.reduce((sum, item) => sum + item.tokens, 0);
}

function formatTokens(value: number): string {
  // From 999,950 the K form would round up to "1000K".
  if (value >= 999_950) {
    return `${String(Math.round(value / 100_000) / 10)}M`;
  }
  if (value >= 1_000) {
    return `${String(Math.round(value / 100) / 10)}K`;
  }
  return String(Math.round(value));
}

/** Every percentage is a share of the whole window; whole numbers drop ".0". */
function formatShare(tokens: number, windowTokens: number): string {
  if (windowTokens <= 0) return "0%";
  const percent = (tokens / windowTokens) * 100;
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return `${String(Number(percent.toFixed(1)))}%`;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
