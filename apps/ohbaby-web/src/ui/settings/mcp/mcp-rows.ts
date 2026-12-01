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
      return `${String(count)} ${count === 1 ? "tool" : "tools"}`;
    }
    case "failed":
      return "Failed";
    case "off":
      return "Off";
    case "not-connected":
      return "Not connected";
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
