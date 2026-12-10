import {
  defaultMaxOutputTokens,
  type UiModelSettingsNumericView,
} from "ohbaby-sdk";

/**
 * Fixture numbers for a model with no overrides and nothing detected. The
 * page never computes these; they stand in for what the server reports.
 */
export const AUTO_LIMITS: UiModelSettingsNumericView = {
  effectiveContextWindowTokens: 1_000_000,
  effectiveMaxOutputTokens: defaultMaxOutputTokens(1_000_000),
  contextDiscovery: { status: "unknown" },
};

export const DETECTED_OUTPUT_LIMITS = {
  detectedMaxOutputTokens: 16_384,
  effectiveMaxOutputTokens: 16_384,
} satisfies Partial<UiModelSettingsNumericView>;
