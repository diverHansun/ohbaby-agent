import { resolveRequestReasoning } from "../providers/reasoning.js";
import type { LLMClientInstance, PreparedRequestSettings } from "./types.js";

export function resolveReviewRequestSettings(
  client: LLMClientInstance,
): PreparedRequestSettings {
  const { config } = client;
  const reasoning = resolveRequestReasoning({
    ...config,
    purpose: "auto-review",
  });
  const reviewMaxOutput = Math.min(
    config.maxTokens,
    Math.max(4_096, (reasoning.budgetTokens ?? 0) + 1_024),
  );
  return Object.freeze({
    model: config.model,
    maxTokens: reviewMaxOutput,
    reasoning,
    ...(config.temperature !== undefined
      ? { temperature: config.temperature }
      : {}),
  });
}
