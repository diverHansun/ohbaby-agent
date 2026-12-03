import type { UiPromptCacheUsage } from "ohbaby-sdk";
import type { TokenUsage } from "ohbaby-llm";
import type { ModelUsageEntry } from "../../core/message/usage-history.js";

interface PromptCacheUsageSample {
  readonly accountedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheReadShare: number;
}

/** Fold retained request facts in stable history order (the tie-breaker for equal end times). */
export function projectPromptCacheUsage(
  sessionId: string,
  entries: readonly ModelUsageEntry[],
): UiPromptCacheUsage {
  let accountedInputTokens = 0;
  let cacheReadTokens = 0;
  let latestEndedAt = -Infinity;
  let latestCacheReadShare: number | null = null;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.requestId !== undefined) {
      if (seen.has(entry.requestId)) continue;
      seen.add(entry.requestId);
    }
    const sample = promptCacheUsageSample(entry.usage);
    if (entry.endedAt >= latestEndedAt) {
      latestEndedAt = entry.endedAt;
      latestCacheReadShare = sample?.cacheReadShare ?? null;
    }
    if (sample) {
      accountedInputTokens += sample.accountedInputTokens;
      cacheReadTokens += sample.cacheReadTokens;
    }
  }
  return {
    sessionId,
    accountedInputTokens,
    cacheReadTokens,
    latestCacheReadShare,
    cacheReadShare:
      accountedInputTokens === 0
        ? null
        : cacheReadTokens / accountedInputTokens,
  };
}

function promptCacheUsageSample(
  usage: TokenUsage | undefined,
): PromptCacheUsageSample | null {
  const breakdown = usage?.inputBreakdown;
  const observed = breakdown?.observed;
  if (
    usage === undefined ||
    breakdown === undefined ||
    observed?.cacheRead !== true
  ) {
    return null;
  }

  const accountedInputTokens = usage.inputTokens;
  if (
    !isNonNegativeInteger(usage.outputTokens) ||
    !isNonNegativeInteger(usage.totalTokens) ||
    usage.totalTokens !== usage.inputTokens + usage.outputTokens ||
    !isNonNegativeInteger(breakdown.uncached) ||
    !isNonNegativeInteger(breakdown.cacheRead) ||
    !isNonNegativeInteger(breakdown.cacheWrite) ||
    !isNonNegativeInteger(accountedInputTokens) ||
    accountedInputTokens === 0 ||
    breakdown.uncached + breakdown.cacheRead + breakdown.cacheWrite !==
      accountedInputTokens ||
    breakdown.cacheRead > accountedInputTokens
  ) {
    return null;
  }

  return {
    accountedInputTokens,
    cacheReadShare: breakdown.cacheRead / accountedInputTokens,
    cacheReadTokens: breakdown.cacheRead,
  };
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}
