export type UiConnectModelInterfaceProvider =
  | "openai-compatible"
  | "openai-responses"
  | "anthropic";
export type UiCurrentModelInterfaceProvider = UiConnectModelInterfaceProvider;

/** Runtime fallbacks when a model has no override and no detected value. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;

export function defaultMaxOutputTokens(
  contextWindowTokens: number,
  detectedMaxOutputTokens?: number,
): number {
  return Math.max(
    1,
    Math.min(
      DEFAULT_MAX_OUTPUT_TOKENS,
      Math.floor(contextWindowTokens / 4),
      detectedMaxOutputTokens !== undefined &&
        Number.isInteger(detectedMaxOutputTokens) &&
        detectedMaxOutputTokens > 0
        ? detectedMaxOutputTokens
        : Infinity,
    ),
  );
}

/** What an empty token field uses, as Settings and /connect show it. */
export function automaticTokenLimitText(
  field: "contextWindowTokens" | "maxOutputTokens",
  view?: Partial<
    Pick<
      UiModelSettingsNumericView,
      | "detectedContextWindowTokens"
      | "detectedMaxOutputTokens"
      | "contextDiscovery"
      | "effectiveContextWindowTokens"
    >
  >,
): string {
  const amount = (value: number): string => value.toLocaleString("en-US");
  if (field === "maxOutputTokens") {
    const contextWindow =
      view?.effectiveContextWindowTokens ??
      view?.detectedContextWindowTokens ??
      DEFAULT_CONTEXT_WINDOW_TOKENS;
    const detected = view?.detectedMaxOutputTokens;
    const value = defaultMaxOutputTokens(contextWindow, detected);
    return `${amount(value)} (${detected === value ? "detected" : "default"})`;
  }
  const detected = view?.detectedContextWindowTokens;
  if (detected !== undefined) return `${amount(detected)} (detected)`;
  if (view?.contextDiscovery?.status === "detecting") return "Detecting…";
  return `${amount(DEFAULT_CONTEXT_WINDOW_TOKENS)} (default)`;
}

export function isConnectModelInterfaceProvider(
  value: unknown,
): value is UiConnectModelInterfaceProvider {
  return (
    value === "openai-compatible" ||
    value === "openai-responses" ||
    value === "anthropic"
  );
}

export interface UiConnectModelInput {
  readonly provider: string;
  readonly baseUrl: string;
  readonly interfaceProvider: UiConnectModelInterfaceProvider;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly contextWindowTokens?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly reasoning?: UiReasoningConfig;
}

export interface UiConnectModelResult {
  readonly provider: string;
  readonly baseUrl: string;
  readonly interfaceProvider: UiConnectModelInterfaceProvider;
  readonly apiKeyEnv?: string;
  readonly model: string;
  readonly contextWindowTokens: number;
  readonly contextWindowSource: "detected" | "user" | "default";
  readonly maxOutputTokens?: number;
  readonly modelJsonPath: string;
  readonly envPath: string;
  readonly saved: true;
  readonly warning?: string;
}

/** User overrides and automatic evidence are distinct from runtime budgets. */
export interface UiModelSettingsNumericView {
  readonly contextWindowTokens?: number;
  readonly detectedContextWindowTokens?: number;
  readonly effectiveContextWindowTokens: number;
  readonly maxOutputTokens?: number;
  readonly detectedMaxOutputTokens?: number;
  readonly effectiveMaxOutputTokens: number;
  readonly contextDiscovery: {
    readonly status: "detecting" | "identified" | "unknown";
    readonly reason?: string;
  };
  readonly tokenBudgetIssue?: {
    readonly code: "MODEL_TOKEN_LIMITS_INCOMPATIBLE";
    readonly contextWindowTokens: number;
    readonly maxOutputTokens: number;
  };
  readonly reasoningNotice?: "unsupported-anthropic-effort-cleared";
}

export interface UiCurrentModelConfig extends UiModelSettingsNumericView {
  readonly id: string;
  readonly source: "explicit" | "default";
  readonly reasoning?: UiReasoningCapabilityView;
  readonly provider: string;
  readonly baseUrl: string;
  readonly interfaceProvider: UiCurrentModelInterfaceProvider;
  readonly apiKeyEnv?: string;
  readonly model: string;
}

export interface UiProbeModelContextWindowInput {
  readonly provider?: string;
  readonly baseUrl: string;
  readonly interfaceProvider: UiConnectModelInterfaceProvider;
  readonly apiKeyEnv?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

export interface UiProbeModelContextWindowResult {
  readonly reasoning?: UiReasoningCapabilityView;
  readonly contextWindowTokens: number;
  readonly contextWindowSource: "detected" | "user" | "default";
  readonly maxOutputTokens?: number;
  readonly warning?: string;
}

export function inferConnectModelInterfaceProvider(
  baseUrl: string,
): UiConnectModelInterfaceProvider {
  const lower = baseUrl.toLowerCase();
  return lower.includes("anthropic") ||
    lower.includes("/api/anthropic") ||
    lower.endsWith("/anthropic") ||
    lower.includes("/v1/messages")
    ? "anthropic"
    : "openai-compatible";
}

/** A nonblocking warning for verified request-path risks. */
export function connectUrlPathWarning(
  baseUrl: string,
  interfaceProvider: UiConnectModelInterfaceProvider,
  model?: string,
): string | undefined {
  const resource = {
    "openai-compatible": "/chat/completions",
    "openai-responses": "/responses",
    anthropic: "/messages",
  }[interfaceProvider];
  let path: string;
  let hostname: string;
  try {
    const url = new URL(baseUrl);
    path = url.pathname.replace(/\/+$/u, "").toLowerCase();
    hostname = url.hostname.toLowerCase();
  } catch {
    return undefined;
  }
  if (
    interfaceProvider === "anthropic" &&
    hostname === "zenmux.ai" &&
    path === "/api/v1" &&
    model?.trim().toLowerCase() === "anthropic/claude-sonnet-5"
  ) {
    return "ZenMux Anthropic Messages: a full Claude Sonnet 5 request returned HTTP 500 at /api/v1. Try https://zenmux.ai/api/anthropic. You can still save this URL.";
  }
  const existingResource = [
    "/chat/completions",
    "/responses",
    "/messages",
  ].find((candidate) => path.endsWith(candidate));
  return existingResource
    ? `Base URL already ends with '${existingResource}'; this client appends '${resource}' as its request path. Check the URL before sending.`
    : undefined;
}

/** Persisted preference; omitted fields select the current confirmed default. */
export interface UiReasoningConfig {
  readonly enabled?: boolean;
  readonly effort?: string;
}
/** Sanitized public evidence. Protocol mapping and credentials are private. */
export interface UiReasoningCapabilityView {
  readonly status: (typeof UI_REASONING_STATUSES)[number];
  readonly mode?: "none" | "binary" | "effort";
  readonly supportsDisabled?: boolean;
  readonly efforts: readonly string[];
  readonly default?: UiReasoningConfig;
  readonly source?: string;
  readonly reason?: string;
}

export const UI_REASONING_STATUSES = [
  "detecting",
  "identified",
  "unknown",
] as const;
export function isUiReasoningConfig(
  value: unknown,
): value is UiReasoningConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).every((key) => key === "enabled" || key === "effort") &&
    (record.enabled === undefined || typeof record.enabled === "boolean") &&
    (record.effort === undefined ||
      (typeof record.effort === "string" &&
        record.effort.trim() !== "" &&
        !["none", "off", "disabled"].includes(
          record.effort.trim().toLowerCase(),
        )))
  );
}
