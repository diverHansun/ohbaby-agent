/**
 * Validation functions for LLM configuration.
 * All functions are pure and stateless.
 */

import { ConfigError } from "./types.js";
import type {
  InterfaceProviderKind,
  ModelJsonConfig,
  PromptCachePolicy,
  ReasoningConfig,
  ReasoningCapabilities,
} from "./types.js";

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const INTERFACE_PROVIDER_KINDS = new Set<InterfaceProviderKind>([
  "openai-compatible",
  "openai-responses",
  "anthropic",
]);
const PROMPT_CACHE_POLICIES = new Set<PromptCachePolicy>([
  "auto",
  "enabled",
  "disabled",
]);

function formatInvalidValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }

  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function validateInterfaceProviderValue(value: unknown): void {
  if (value === undefined) {
    return;
  }

  if (
    typeof value !== "string" ||
    !INTERFACE_PROVIDER_KINDS.has(value as InterfaceProviderKind)
  ) {
    throw new ConfigError(
      `Invalid apiConfig.interfaceProvider: ${formatInvalidValue(
        value,
      )}. Must be 'openai-compatible', 'openai-responses', or 'anthropic'`,
      "INVALID_FIELD",
      { value },
    );
  }
}

function validatePromptCacheValue(value: unknown): void {
  if (value === undefined) {
    return;
  }

  if (
    typeof value !== "string" ||
    !PROMPT_CACHE_POLICIES.has(value as PromptCachePolicy)
  ) {
    throw new ConfigError(
      `Invalid apiConfig.promptCache: ${formatInvalidValue(
        value,
      )}. Must be 'auto', 'enabled', or 'disabled'`,
      "INVALID_FIELD",
      { value },
    );
  }
}

function validateApiKeyEnvValue(value: string): void {
  if (!ENV_VAR_NAME_PATTERN.test(value)) {
    throw new ConfigError(
      `Invalid apiConfig.apiKeyEnv: ${formatInvalidValue(
        value,
      )}. Must be a valid environment variable name`,
      "INVALID_FIELD",
      { value },
    );
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && value > 0 && Number.isInteger(value);
}

function validateModelProfile(profile: unknown, index: number): void {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    throw new ConfigError(
      `Invalid models[${String(index)}]: expected an object`,
      "INVALID_FIELD",
      { index, value: profile },
    );
  }

  const record = profile as Record<string, unknown>;
  if (
    record.conversationUpdates !== undefined &&
    typeof record.conversationUpdates !== "boolean"
  ) {
    throw new ConfigError(
      "Invalid model profile conversationUpdates",
      "INVALID_FIELD",
    );
  }
  if (record.mediaCapabilities !== undefined) {
    const media = record.mediaCapabilities as Record<string, unknown> | null;
    if (
      !media ||
      !["image", "audio", "video"].every(
        (kind) =>
          media[kind] === "supported" ||
          media[kind] === "unsupported" ||
          media[kind] === "unknown",
      )
    )
      throw new ConfigError(
        "Invalid model media capabilities",
        "INVALID_FIELD",
      );
  }
  validateReasoningCapabilities(record.reasoningCapabilities);
  validateInterfaceProviderValue(record.interfaceProvider);
  if (
    record.baseUrl !== undefined &&
    (typeof record.baseUrl !== "string" ||
      !/^https?:\/\//u.test(record.baseUrl))
  ) {
    throw new ConfigError("Invalid model profile baseUrl", "INVALID_FIELD");
  }
  if (record.id !== undefined && typeof record.id !== "string") {
    throw new ConfigError(
      `Invalid models[${String(index)}].id: expected a string`,
      "INVALID_FIELD",
      { index, value: record.id },
    );
  }
  if (record.provider !== undefined && typeof record.provider !== "string") {
    throw new ConfigError(
      `Invalid models[${String(index)}].provider: expected a string`,
      "INVALID_FIELD",
      { index, value: record.provider },
    );
  }
  if (typeof record.model !== "string" || record.model.trim() === "") {
    throw new ConfigError(
      `Invalid models[${String(index)}].model: expected a non-empty string`,
      "INVALID_FIELD",
      { index, value: record.model },
    );
  }
  if (record.label !== undefined && typeof record.label !== "string") {
    throw new ConfigError(
      `Invalid models[${String(index)}].label: expected a string`,
      "INVALID_FIELD",
      { index, value: record.label },
    );
  }
  if (!isPositiveInteger(record.contextWindowTokens)) {
    throw new ConfigError(
      `Invalid models[${String(
        index,
      )}].contextWindowTokens: ${formatInvalidValue(
        record.contextWindowTokens,
      )}. Must be a positive integer`,
      "INVALID_MAX_TOKENS",
      { index, value: record.contextWindowTokens },
    );
  }
  if (
    record.maxOutputTokens !== undefined &&
    !isPositiveInteger(record.maxOutputTokens)
  ) {
    throw new ConfigError(
      `Invalid models[${String(index)}].maxOutputTokens: ${formatInvalidValue(
        record.maxOutputTokens,
      )}. Must be a positive integer`,
      "INVALID_MAX_TOKENS",
      { index, value: record.maxOutputTokens },
    );
  }
}

/**
 * Validate the structure and values of ModelJsonConfig.
 * Throws ConfigError if validation fails.
 */
export function validateModelJson(
  config: unknown,
): asserts config is ModelJsonConfig {
  if (!config || typeof config !== "object") {
    throw new ConfigError(
      "Invalid model.json: expected an object",
      "INVALID_JSON",
    );
  }

  const obj = config as Record<string, unknown>;
  const errors: string[] = [];

  // Validate required top-level fields
  if (!obj.provider || typeof obj.provider !== "string") {
    errors.push("provider (string) is required");
  }

  if (!obj.defaultModel || typeof obj.defaultModel !== "string") {
    errors.push("defaultModel (string) is required");
  }

  // Validate apiConfig
  if (!obj.apiConfig || typeof obj.apiConfig !== "object") {
    errors.push("apiConfig (object) is required");
  } else {
    const apiConfig = obj.apiConfig as Record<string, unknown>;

    if (!apiConfig.baseUrl || typeof apiConfig.baseUrl !== "string") {
      errors.push("apiConfig.baseUrl (string) is required");
    }

    if (apiConfig.apiKeyEnv !== undefined) {
      if (typeof apiConfig.apiKeyEnv !== "string") {
        errors.push("apiConfig.apiKeyEnv must be a string when provided");
      } else if (apiConfig.apiKeyEnv.trim() === "") {
        throw new ConfigError(
          `Invalid apiConfig.apiKeyEnv: ${formatInvalidValue(apiConfig.apiKeyEnv)}. Must be a valid environment variable name`,
          "INVALID_FIELD",
          { value: apiConfig.apiKeyEnv },
        );
      } else {
        validateApiKeyEnvValue(apiConfig.apiKeyEnv);
      }
    }

    validateInterfaceProviderValue(apiConfig.interfaceProvider);
    validatePromptCacheValue(apiConfig.promptCache);
  }

  // Validate llmParams
  if (!obj.llmParams || typeof obj.llmParams !== "object") {
    errors.push("llmParams (object) is required");
  } else {
    const llmParams = obj.llmParams as Record<string, unknown>;

    validateReasoningConfig(llmParams.reasoning);
    if (
      llmParams.temperature !== undefined &&
      (typeof llmParams.temperature !== "number" ||
        !Number.isFinite(llmParams.temperature) ||
        llmParams.temperature < 0 ||
        llmParams.temperature > 2)
    ) {
      throw new ConfigError(
        `Invalid temperature: ${formatInvalidValue(llmParams.temperature)}. Must be between 0 and 2`,
        "INVALID_TEMPERATURE",
        { value: llmParams.temperature },
      );
    }

    if (typeof llmParams.maxTokens !== "number") {
      errors.push("llmParams.maxTokens (number) is required");
    } else if (
      llmParams.maxTokens <= 0 ||
      !Number.isInteger(llmParams.maxTokens)
    ) {
      throw new ConfigError(
        `Invalid maxTokens: ${String(llmParams.maxTokens)}. Must be a positive integer`,
        "INVALID_MAX_TOKENS",
        { value: llmParams.maxTokens },
      );
    }

    if (
      llmParams.contextWindowTokens !== undefined &&
      (typeof llmParams.contextWindowTokens !== "number" ||
        llmParams.contextWindowTokens <= 0 ||
        !Number.isInteger(llmParams.contextWindowTokens))
    ) {
      throw new ConfigError(
        `Invalid contextWindowTokens: ${formatInvalidValue(
          llmParams.contextWindowTokens,
        )}. Must be a positive integer`,
        "INVALID_MAX_TOKENS",
        { value: llmParams.contextWindowTokens },
      );
    }
  }

  if (obj.models !== undefined) {
    if (!Array.isArray(obj.models)) {
      throw new ConfigError(
        "Invalid models: expected an array",
        "INVALID_FIELD",
        { value: obj.models },
      );
    }
    obj.models.forEach(validateModelProfile);
  }

  if (errors.length > 0) {
    throw new ConfigError(
      `Invalid model.json: ${errors.join("; ")}`,
      "MISSING_FIELD",
      { missingFields: errors },
    );
  }
}

const DISABLED_EFFORTS = new Set(["none", "off", "disabled"]);
export function isReasoningEffort(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed !== "" && !DISABLED_EFFORTS.has(trimmed.toLowerCase());
}
export function validateReasoningConfig(
  value: unknown,
): asserts value is ReasoningConfig | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(
      "Invalid reasoning: expected an object",
      "INVALID_FIELD",
    );
  }
  const record = value as Record<string, unknown>;
  if (
    (record.enabled !== undefined && typeof record.enabled !== "boolean") ||
    (record.effort !== undefined && !isReasoningEffort(record.effort))
  ) {
    throw new ConfigError(
      "Invalid reasoning: enabled must be boolean; effort must be a nonempty strength (use enabled=false to disable)",
      "INVALID_FIELD",
    );
  }
}
export function validateReasoningCapabilities(
  value: unknown,
): asserts value is ReasoningCapabilities | undefined {
  if (value === undefined) return;
  const invalid = (): never => {
    throw new ConfigError(
      "Invalid reasoning capabilities: check mode, wire, supported efforts and mappings",
      "INVALID_FIELD",
    );
  };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid();
  const record = value as Record<string, unknown>;
  if (
    !["none", "binary", "effort"].includes(String(record.mode)) ||
    ![
      "none",
      "openai",
      "anthropic-adaptive",
      "anthropic-budget",
      "thinking",
      "enable-thinking",
      "reasoning",
    ].includes(String(record.wire)) ||
    typeof record.supportsDisabled !== "boolean"
  )
    return invalid();
  if (
    record.temperature !== undefined &&
    !["allowed", "unsupported", "disabled-only"].includes(
      formatInvalidValue(record.temperature),
    )
  )
    return invalid();
  if (
    record.mode === "none" &&
    (record.wire !== "none" || !record.supportsDisabled)
  )
    return invalid();
  if (record.mode !== "none" && record.wire === "none") return invalid();
  if (
    record.mode === "binary" &&
    !["thinking", "enable-thinking", "reasoning"].includes(String(record.wire))
  )
    return invalid();
  if (
    record.efforts !== undefined &&
    (!Array.isArray(record.efforts) ||
      record.efforts.length === 0 ||
      !record.efforts.every(isReasoningEffort))
  )
    return invalid();
  if (
    record.mode === "effort" &&
    (!Array.isArray(record.efforts) ||
      ["thinking", "enable-thinking"].includes(String(record.wire)))
  )
    return invalid();
  if (
    record.mode !== "effort" &&
    (record.efforts !== undefined ||
      record.effortMap !== undefined ||
      record.budgets !== undefined)
  )
    return invalid();
  if (
    record.defaultEffort !== undefined &&
    (!isReasoningEffort(record.defaultEffort) ||
      !Array.isArray(record.efforts) ||
      !record.efforts.includes(record.defaultEffort))
  )
    return invalid();
  if (
    record.effortOrder !== undefined &&
    (!Array.isArray(record.effortOrder) ||
      !Array.isArray(record.efforts) ||
      record.effortOrder.length !== record.efforts.length ||
      new Set(record.effortOrder).size !== record.effortOrder.length ||
      !record.effortOrder.every(
        (value) =>
          isReasoningEffort(value) &&
          (record.efforts as unknown[]).includes(value),
      ))
  )
    return invalid();
  for (const field of ["effortMap", "budgets"] as const) {
    const mapping = record[field];
    if (mapping === undefined) continue;
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping))
      return invalid();
    for (const [key, mapped] of Object.entries(mapping)) {
      if (!isReasoningEffort(key)) return invalid();
      if (
        field === "effortMap"
          ? !isReasoningEffort(mapped) ||
            !(Array.isArray(record.efforts) && record.efforts.includes(mapped))
          : !isPositiveInteger(mapped)
      )
        return invalid();
    }
  }
  if (
    record.minBudgetTokens !== undefined &&
    !isPositiveInteger(record.minBudgetTokens)
  )
    return invalid();
  if (record.wire === "anthropic-budget" && record.budgets === undefined)
    return invalid();
}
