import type { UiModelSettingsNumericView } from "./connect-model.js";

/** Instance settings HTTP reads use the workspace directory header, with no request body. */
export interface UiSettingsMcpTool {
  readonly name: string;
  readonly description: string;
  readonly mcpToolName: string;
}

export interface UiSettingsMcpServer {
  readonly name: string;
  readonly origin: "global" | "project" | "plugin";
  readonly enabled: boolean;
  readonly status: "connected" | "failed" | "disconnected" | "disabled";
  /** A historical configuration uses a transport this daemon no longer supports. */
  readonly unsupportedTransport?: true;
  readonly error?: string;
  readonly toolCount: number;
  readonly tools: readonly UiSettingsMcpTool[];
}

export interface UiSettingsSkill {
  readonly name: string;
  readonly description: string;
  readonly source:
    | "project-native"
    | "user-native"
    | "claude-compatible"
    | "agents-compatible"
    | "codex-home"
    | "plugin";
  readonly scope: "user" | "project";
  readonly location: string;
  readonly userInvocable: boolean;
  readonly modelInvocable: boolean;
}

export interface UiSettingsAgent {
  readonly name: string;
  readonly description: string;
  readonly mode: "primary" | "subagent" | "all";
  readonly hidden: boolean;
  readonly origin: "builtin" | "global" | "project";
}

export interface UiSettingsMcpStatusResponse {
  readonly ok: true;
  readonly servers: readonly UiSettingsMcpServer[];
}

export interface UiSettingsSkillsResponse {
  readonly ok: true;
  readonly skills: readonly UiSettingsSkill[];
}

export interface UiSettingsAgentsResponse {
  readonly ok: true;
  readonly agents: readonly UiSettingsAgent[];
}

export interface UiSettingsSearchDefaults {
  readonly searchDepth: "basic" | "advanced";
  readonly maxResults: number;
  readonly topic: "general" | "news" | "finance";
  readonly timeout: number;
}
export interface UiSettingsSearch {
  readonly provider: "tavily";
  readonly apiKeyEnv: string | null;
  readonly apiKeyConfigured: boolean;
  readonly baseUrl?: string;
  readonly defaults: UiSettingsSearchDefaults;
}
export interface UiSettingsSearchUpdate {
  readonly provider?: "tavily";
  readonly apiKeyEnv?: string | null;
  /** Omitted keeps the saved credential; empty clears target usage. */
  readonly apiKey?: string;
  readonly baseUrl?: string | null;
  readonly defaults?: Partial<UiSettingsSearchDefaults>;
}
export interface UiSettingsSearchResponse extends UiSettingsSearch {
  readonly ok: true;
}
export interface UiSettingsHistory {
  readonly enabled: boolean;
}
export interface UiSettingsHistoryResponse extends UiSettingsHistory {
  readonly ok: true;
}
export interface UiSettingsSecretPatch {
  readonly set?: Readonly<Record<string, string>>;
  readonly unset?: readonly string[];
}
export type UiSettingsMcpTransport = "stdio" | "http" | "http_streamable";
export type UiSettingsMcpProtocolMode = "auto" | "2026-07-28" | "legacy";
export interface UiSettingsGlobalMcpServer {
  readonly name: string;
  readonly transport: UiSettingsMcpTransport;
  readonly enabled: boolean;
  readonly trust: boolean;
  readonly timeout: number;
  readonly protocol?: UiSettingsMcpProtocolMode;
  readonly includeTools?: readonly string[];
  readonly excludeTools?: readonly string[];
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
}
export interface UiSettingsMcpServerUpdate {
  readonly transport?: UiSettingsMcpTransport;
  readonly enabled?: boolean;
  readonly trust?: boolean;
  readonly timeout?: number;
  readonly protocol?: UiSettingsMcpProtocolMode;
  readonly includeTools?: readonly string[];
  readonly excludeTools?: readonly string[];
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly env?: UiSettingsSecretPatch;
  readonly headers?: UiSettingsSecretPatch;
}
export interface UiSettingsGlobalMcpServersResponse {
  readonly ok: true;
  readonly servers: readonly UiSettingsGlobalMcpServer[];
}
export interface UiSettingsMcpServerUpdateResponse extends UiSettingsGlobalMcpServer {
  readonly ok: true;
  readonly overriddenIn: readonly string[];
}
export interface UiSettingsMcpServerDeleteResponse {
  readonly ok: true;
}
/** Reconnect takes no body and requires the workspace header. */
export type UiSettingsMcpReconnectResponse = UiSettingsMcpStatusResponse;
export interface UiSettingsInstanceBusyResponse {
  readonly ok: false;
  readonly error: { readonly code: "INSTANCE_BUSY"; readonly message: string };
}
export interface UiSettingsAboutResponse {
  readonly ok: true;
  readonly version: string;
  readonly ohbabyHome: string;
  /** Directory containing the active diagnostic file, when logging is enabled. */
  readonly logDirectory?: string;
  readonly diagnosticsFile?: string;
  readonly defaultDirectory: string;
}

export interface UiSettingsModelCreate {
  readonly reasoning?: import("./connect-model.js").UiReasoningConfig;
  readonly provider: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly interfaceProvider:
    | "openai-compatible"
    | "openai-responses"
    | "anthropic";
  readonly promptCache?: "auto" | "enabled" | "disabled";
  readonly conversationUpdates?: boolean;
  readonly label?: string;
  readonly apiKeyEnv?: string | null;
  readonly apiKey?: string;
  readonly autoCompactWindowTokens?: number;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}
export type UiSettingsModelPatch = Partial<
  Omit<
    UiSettingsModelCreate,
    | "label"
    | "reasoning"
    | "autoCompactWindowTokens"
    | "contextWindowTokens"
    | "maxOutputTokens"
  >
> & {
  readonly label?: string | null;
  readonly autoCompactWindowTokens?: number | null;
  readonly contextWindowTokens?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly reasoning?: import("./connect-model.js").UiReasoningConfig | null;
};
export interface UiSettingsModelSelect {
  readonly id: string;
}
export interface UiSettingsModelSubagentSelect {
  readonly id: string | null;
  readonly reasoning?: import("./connect-model.js").UiReasoningConfig;
}
export interface UiSettingsModel extends UiModelSettingsNumericView {
  readonly autoCompactWindowTokens?: number;
  readonly reasoningDefault?: import("./connect-model.js").UiReasoningConfig;
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly label?: string;
  readonly baseUrl?: string;
  readonly interfaceProvider?: UiSettingsModelCreate["interfaceProvider"];
  readonly promptCache?: UiSettingsModelCreate["promptCache"];
  readonly conversationUpdates?: boolean;
  readonly apiKeyEnv?: string;
  readonly apiKeyConfigured: boolean;
  readonly configurationComplete: boolean;
  readonly reasoning: import("./connect-model.js").UiReasoningCapabilityView;
}
export interface UiSettingsModels {
  readonly active: {
    readonly id: string;
    readonly provider: string;
    readonly model: string;
  } | null;
  readonly subagent: UiSettingsSubagentModel | null;
  readonly models: readonly UiSettingsModel[];
}
export interface UiSettingsSubagentModel {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly label?: string;
  readonly configurationComplete: boolean;
  readonly reasoning?: import("./connect-model.js").UiReasoningConfig;
}
export interface UiSettingsModelsResponse extends UiSettingsModels {
  readonly ok: true;
}
/** Mutations return the same complete ordered settings projection. */
export type UiSettingsModelCreateResponse = UiSettingsModelsResponse;
export type UiSettingsModelPatchResponse = UiSettingsModelsResponse;
export type UiSettingsModelSelectResponse = UiSettingsModelsResponse;
export type UiSettingsModelDeleteResponse = UiSettingsModelsResponse;
export type UiSettingsModelProviderDeleteResponse = UiSettingsModelsResponse;

/** Discover the saved target without selecting it; unknown is a successful result. */
export interface UiSettingsModelProbe {
  readonly id: string;
}
export interface UiSettingsModelProbeResponse {
  readonly ok: true;
  readonly reasoning: import("./connect-model.js").UiReasoningCapabilityView;
}

/** Stable codes on every global settings route failure. */
export type UiSettingsErrorCode =
  | "VALIDATION_FAILED"
  | "MODEL_NOT_FOUND"
  | "MODEL_CONFIG_INCOMPLETE"
  | "MCP_SERVER_NOT_FOUND"
  | "UNAUTHORIZED"
  | "INVALID_JSON"
  | "REQUEST_TOO_LARGE"
  | "SETTINGS_ACCESS_FAILED";
/**
 * One invalid field. `path` follows the request body (e.g. `["defaults",
 * "timeout"]`); `message` is fixed wording and never quotes the submitted value.
 */
export interface UiSettingsFieldError {
  readonly path: readonly (string | number)[];
  readonly message: string;
}
export interface UiSettingsError {
  readonly code: UiSettingsErrorCode;
  readonly message: string;
  /** Present on `VALIDATION_FAILED`. */
  readonly fields?: readonly UiSettingsFieldError[];
}
export interface UiSettingsErrorResponse {
  readonly ok: false;
  readonly error: UiSettingsError;
}
