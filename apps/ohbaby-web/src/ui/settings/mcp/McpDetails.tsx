import type { UiSettingsMcpTool } from "ohbaby-sdk";
import type { ReactElement, ReactNode } from "react";
import { Fragment, useState } from "react";
import {
  approvalLabel,
  commandWords,
  failureReason,
  timeoutLabel,
  transportLabel,
  type McpServerRow,
} from "./mcp-rows.js";

/** Tools shown before `Show all`. */
export const MCP_TOOLS_PREVIEW = 10;

/**
 * Read-only detail of one global MCP server, expanded under its row
 * (05 McpDetails): its config, why it failed and its tools. The row already
 * shows the status, so the detail does not repeat it. Optional fields without
 * a value are left out; env and header values never reach the page, only
 * their names. No save, toggle or reconnect (D25).
 */
export function McpDetails(props: {
  readonly row: McpServerRow;
}): ReactElement {
  const { config, live } = props.row;
  const lines: [string, ReactNode][] = [];
  if (props.row.status === "failed" && live?.error)
    lines.push([
      "Reason",
      <span key="reason" className="ohb-mcp-error">
        {failureReason(props.row.name, live.error)}
      </span>,
    ]);
  lines.push([
    "Transport",
    config ? transportLabel(config.transport) : "Legacy SSE",
  ]);
  if (config) {
    if (config.command !== undefined)
      lines.push([
        "Command",
        <code key="command" className="ohb-mcp-code ohb-mcp-command">
          {commandWords(config.command, config.args).map((word, index) => (
            <Fragment key={index}>
              {index > 0 ? " " : null}
              <span>{word}</span>
            </Fragment>
          ))}
        </code>,
      ]);
    if (config.url !== undefined)
      lines.push([
        "URL",
        <code key="url" className="ohb-mcp-code">
          {config.url}
        </code>,
      ]);
    if (config.cwd !== undefined)
      lines.push([
        "Start in",
        <code key="cwd" className="ohb-mcp-code">
          {config.cwd}
        </code>,
      ]);
    if (config.envKeys.length > 0)
      lines.push(["Environment", names(config.envKeys)]);
    if (config.headerKeys.length > 0)
      lines.push(["Headers", names(config.headerKeys)]);
    if (config.includeTools && config.includeTools.length > 0)
      lines.push(["Include tools", names(config.includeTools)]);
    if (config.excludeTools && config.excludeTools.length > 0)
      lines.push(["Exclude tools", names(config.excludeTools)]);
    lines.push(["Timeout", timeoutLabel(config.timeout)]);
    lines.push(["Approval", approvalLabel(config.trust)]);
  }

  return (
    <div className="ohb-mcp-details">
      <dl className="ohb-mcp-config">
        {lines.map(([label, value]) => (
          <div key={label} className="ohb-mcp-config-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {live && live.tools.length > 0 ? <McpTools tools={live.tools} /> : null}
    </div>
  );
}

/**
 * One line per tool: its name and the first line of its description. A tool
 * opens in place to its full description; past ten tools the rest wait
 * behind `Show all`.
 */
function McpTools(props: {
  readonly tools: readonly UiSettingsMcpTool[];
}): ReactElement {
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const hidden = props.tools.length > MCP_TOOLS_PREVIEW && !showAll;
  const tools = hidden ? props.tools.slice(0, MCP_TOOLS_PREVIEW) : props.tools;
  return (
    <div className="ohb-mcp-tools">
      <h4>Tools</h4>
      <ul>
        {tools.map((tool) => {
          const name = (
            <code className="ohb-mcp-code ohb-mcp-tool-name">
              {tool.mcpToolName}
            </code>
          );
          if (!tool.description)
            return (
              <li key={tool.name}>
                <div className="ohb-mcp-tool">{name}</div>
              </li>
            );
          const expanded = open.has(tool.name);
          return (
            <li key={tool.name}>
              <button
                type="button"
                className={`ohb-mcp-tool${expanded ? " is-open" : ""}`}
                aria-expanded={expanded}
                onClick={() => {
                  setOpen((current) => {
                    const next = new Set(current);
                    if (next.has(tool.name)) next.delete(tool.name);
                    else next.add(tool.name);
                    return next;
                  });
                }}
              >
                {name}
                <span className="ohb-mcp-tool-description">
                  {expanded ? tool.description : firstLine(tool.description)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hidden ? (
        <button
          type="button"
          className="ohb-mcp-show-all"
          onClick={() => {
            setShowAll(true);
          }}
        >
          Show all
        </button>
      ) : null}
    </div>
  );
}

function firstLine(text: string): string {
  return text.trimStart().split("\n", 1)[0] ?? "";
}

function names(values: readonly string[]): ReactElement {
  return (
    <span className="ohb-mcp-lines">
      {values.map((value) => (
        <code key={value} className="ohb-mcp-code">
          {value}
        </code>
      ))}
    </span>
  );
}
