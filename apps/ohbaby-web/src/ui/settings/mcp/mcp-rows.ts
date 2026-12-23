import { t, plural, getLocale } from "../../../i18n/index.js";
import type {
  UiSettingsGlobalMcpServer,
  UiSettingsMcpServer,
} from "ohbaby-sdk";

export type McpRowStatus =
  | "connected"
  | "failed"
  | "off"
  | "not-connected"
  | "unknown";

export interface McpServerRow {
  readonly name: string;
  readonly config?: UiSettingsGlobalMcpServer;
  readonly status: McpRowStatus;
  /** The connected instance's view, including unsupported historical entries. */
  readonly live?: UiSettingsMcpServer;
}

/**
 * Global config joined with the instance's actual state by name (06 §2.2).
 * A project override of the same name is what runs. Add status-only rows
 * for unsupported entries so the user can find the migration message.
 */
export function mergeMcpRows(
  servers: readonly UiSettingsGlobalMcpServer[],
  status: readonly UiSettingsMcpServer[] | undefined,
): McpServerRow[] {
  const live = new Map(status?.map((server) => [server.name, server]));
  const rows = servers.map<McpServerRow>((config) => {
    const actual = live.get(config.name);
    live.delete(config.name);
    if (actual?.unsupportedTransport) return unsupportedRow(actual);
    if (!config.enabled) return { name: config.name, config, status: "off" };
    if (!actual) return { name: config.name, config, status: "unknown" };
    const state: McpRowStatus =
      actual.status === "connected"
        ? "connected"
        : actual.status === "failed"
          ? "failed"
          : "not-connected";
    return { name: config.name, config, status: state, live: actual };
  });
  for (const actual of live.values()) {
    if (actual.unsupportedTransport) rows.push(unsupportedRow(actual));
  }
  return rows;
}

function unsupportedRow(live: UiSettingsMcpServer): McpServerRow {
  return { name: live.name, status: live.enabled ? "failed" : "off", live };
}

export function mcpStatusText(row: McpServerRow): string {
  switch (row.status) {
    case "connected": {
      const count = row.live?.toolCount ?? 0;
      return t(
        plural(count) === "one"
          ? "settings.mcp.toolOne"
          : "settings.mcp.toolMany",
        { count },
      );
    }
    case "failed":
      return t("settings.mcp.failed");
    case "off":
      return t("settings.off");
    case "not-connected":
      return t("settings.mcp.disconnected");
    case "unknown":
      return "—";
  }
}

const TRANSPORTS: Readonly<
  Record<UiSettingsGlobalMcpServer["transport"], string>
> = {
  stdio: "stdio",
  http: "HTTP",
  http_streamable: "Streamable HTTP",
};

export function transportLabel(
  transport: UiSettingsGlobalMcpServer["transport"],
): string {
  return TRANSPORTS[transport];
}

/**
 * The stdio launch as one command line, the way it would be typed. An
 * argument with spaces or quotes is single-quoted so its bounds stay visible.
 */
export function commandLine(
  command: string,
  args: readonly string[] = [],
): string {
  return commandWords(command, args).join(" ");
}

/** The words of `commandLine`, each already quoted. */
export function commandWords(
  command: string,
  args: readonly string[] = [],
): string[] {
  return [command, ...args].map(shellWord);
}

function shellWord(word: string): string {
  if (word !== "" && !/[\s'"\\]/u.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Milliseconds as seconds: 60000 → `60 s`, 1500 → `1.5 s`. */
export function timeoutLabel(ms: number): string {
  return `${(ms / 1000).toLocaleString(getLocale(), { maximumFractionDigits: 2, useGrouping: false })} s`;
}

/** What `trust` means for tool calls (`requireExplicitApproval: !trust`). */
export function approvalLabel(trust: boolean): string {
  return trust ? t("settings.mcp.follows") : t("settings.mcp.alwaysAsk");
}

/**
 * The failure without the "Failed to connect to MCP server "x":" lead-in;
 * the row already says the server failed.
 */
export function failureReason(name: string, error: string): string {
  const lead = `Failed to connect to MCP server "${name}": `;
  return error.startsWith(lead) ? error.slice(lead.length) : error;
}
