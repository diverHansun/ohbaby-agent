import type { UiContextWindowUsage, UiPromptCacheUsage } from "ohbaby-sdk";
import { formatContextWindowUsage } from "./usage.js";

const LABEL_WIDTH = 8;

interface CountLabel {
  readonly count: number | undefined;
  readonly label: string;
}

interface PresentCountLabel {
  readonly count: number;
  readonly label: string;
}

export function renderStatusPanel(data: Record<string, unknown>): string {
  const rows: string[] = [
    row("Runtime", getString(data, "status") ?? "unknown"),
  ];
  const sessionId = getString(data, "sessionId");
  const model = formatModelLabel(getRecord(data, "model"));
  const tools = formatTools(getRecord(data, "tools"));
  const mcps = formatMcps(getRecord(data, "mcps"));
  const projectRoot = getString(data, "projectRoot");
  const diagnosticsFilePath = getString(data, "diagnosticsFilePath");
  const promptCacheUsage = toPromptCacheUsage(
    getRecord(data, "promptCacheUsage"),
  );

  rows.push(
    row(
      "Session",
      sessionId ?? (data.sessionId === null ? "Draft" : "Unavailable"),
    ),
  );
  rows.push(row("Mode", executionModeLabel(data.executionMode)));
  rows.push(row("Permission", permissionLevelLabel(data.permissionLevel)));
  if (model) {
    rows.push(row("Model", model));
  }
  rows.push(row("Context", formatContextWindow(data)));
  if (promptCacheUsage) {
    rows.push(row("Cache", formatPromptCacheUsage(promptCacheUsage)));
  }
  if (tools) {
    rows.push(row("Tools", tools));
  }
  if (mcps) {
    rows.push(row("MCP", mcps));
  }
  if (projectRoot) {
    rows.push(row("Project", projectRoot));
  }
  if (diagnosticsFilePath) {
    rows.push(row("Log", diagnosticsFilePath));
  }

  return ["╭─ Status ─", ...rows, "╰──────────"].join("\n");
}

/**
 * Prompt cache usage as shown by /status. The SDK keeps `cacheReadShare` as
 * the session total; `latestCacheReadShare` is the most recent request and
 * is optional because older servers do not send it.
 */
export type PromptCacheUsageView = UiPromptCacheUsage & {
  readonly latestCacheReadShare: number | null;
};

export function formatPromptCacheUsage(usage: PromptCacheUsageView): string {
  return `last request ${formatShare(usage.latestCacheReadShare)} · session ${formatShare(
    usage.cacheReadShare,
  )}`;
}

function formatShare(share: number | null): string {
  return share === null ? "—" : `${String(Math.round(share * 100))}%`;
}

export function toPromptCacheUsage(
  record: Record<string, unknown> | undefined,
): PromptCacheUsageView | null {
  if (!record) {
    return null;
  }
  const accountedInputTokens = getNonNegativeInteger(
    record,
    "accountedInputTokens",
  );
  const cacheReadTokens = getNonNegativeInteger(record, "cacheReadTokens");
  const sessionId = getNonEmptyString(record, "sessionId");
  const cacheReadShare = record.cacheReadShare;
  const latestCacheReadShare = toShareOrNull(record.latestCacheReadShare);
  if (
    accountedInputTokens === undefined ||
    cacheReadTokens === undefined ||
    sessionId === undefined ||
    cacheReadTokens > accountedInputTokens
  ) {
    return null;
  }
  if (accountedInputTokens === 0) {
    return cacheReadTokens === 0 && cacheReadShare === null
      ? {
          accountedInputTokens,
          cacheReadShare,
          cacheReadTokens,
          latestCacheReadShare,
          sessionId,
        }
      : null;
  }
  if (
    typeof cacheReadShare !== "number" ||
    !Number.isFinite(cacheReadShare) ||
    cacheReadShare < 0 ||
    cacheReadShare > 1
  ) {
    return null;
  }
  return {
    accountedInputTokens,
    cacheReadShare,
    cacheReadTokens,
    latestCacheReadShare,
    sessionId,
  };
}

/** Missing or malformed latest share means "unknown", not "hide the row". */
function toShareOrNull(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : null;
}

function row(label: string, value: string): string {
  return `│ ${label.padEnd(LABEL_WIDTH, " ")} ${value}`;
}

function formatContextWindow(data: Record<string, unknown>): string {
  const usage = toContextWindowUsage(getRecord(data, "contextWindow"));
  const formatted = formatContextWindowUsage(usage);
  return formatted === "" ? "Context unavailable" : formatted;
}

function toContextWindowUsage(
  record: Record<string, unknown> | undefined,
): UiContextWindowUsage | null {
  if (!record) {
    return null;
  }
  const currentTokens = getNumber(record, "currentTokens");
  const contextWindowTokens = getNumber(record, "contextWindowTokens");
  const contextWindowRatio = getNumber(record, "contextWindowRatio");
  if (
    currentTokens === undefined ||
    contextWindowTokens === undefined ||
    contextWindowRatio === undefined
  ) {
    return null;
  }

  return {
    contextWindowRatio,
    contextWindowTokens,
    currentTokens,
    estimatedAt: getString(record, "estimatedAt") ?? "",
    modelId: getString(record, "modelId") ?? "",
    sessionId: getString(record, "sessionId") ?? "",
  };
}

function formatModelLabel(
  model: Record<string, unknown> | undefined,
): string | undefined {
  if (!model) {
    return undefined;
  }
  return getString(model, "label") ?? getString(model, "id");
}

export function executionModeLabel(mode: unknown): string {
  if (mode === "auto") return "Auto";
  if (mode === "plan") return "Plan";
  return "Unavailable";
}

export function permissionLevelLabel(level: unknown): string {
  if (level === "default") return "Ask for approval";
  if (level === "full-access") return "Full access";
  return "Unavailable";
}

function formatTools(
  tools: Record<string, unknown> | undefined,
): string | null {
  if (!tools) {
    return null;
  }

  return `${formatCount(getNumber(tools, "builtin"))} builtin, ${formatCount(
    getNumber(tools, "module"),
  )} module, ${formatCount(getNumber(tools, "skill"))} skill, ${formatCount(
    getNumber(tools, "mcp"),
  )} mcp`;
}

function formatMcps(mcps: Record<string, unknown> | undefined): string | null {
  if (!mcps) {
    return null;
  }
  const entries: readonly CountLabel[] = [
    { count: getNumber(mcps, "connected"), label: "connected" },
    { count: getNumber(mcps, "failed"), label: "failed" },
    { count: getNumber(mcps, "disabled"), label: "disabled" },
    { count: getNumber(mcps, "disconnected"), label: "disconnected" },
  ]
    .filter((entry): entry is PresentCountLabel => entry.count !== undefined)
    .filter((entry) => entry.count > 0);
  const parts = entries.map(
    (entry) => `${formatCount(entry.count)} ${entry.label}`,
  );

  return parts.length > 0 ? parts.join(", ") : "none";
}

function formatCount(value: number | undefined): string {
  return String(Math.max(0, Math.round(value ?? 0)));
}

function getRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function getString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function getNonEmptyString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = getString(record, key);
  return value && value.length > 0 ? value : undefined;
}

function getNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = getNumber(record, key);
  return value !== undefined &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

function getNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
}
