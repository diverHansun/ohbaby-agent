import type { UiPromptCacheUsage } from "ohbaby-sdk";
import type { TokenUsage } from "ohbaby-llm";
import { projectPromptCacheUsage } from "../../packages/ohbaby-agent/src/adapters/ui-inprocess/prompt-cache-usage.js";
import type { ModelUsageEntry } from "../../packages/ohbaby-agent/src/core/message/usage-history.js";

/** Feed lifecycle observer samples into the same projection used by /status. */
export function createPromptCacheUsageTracker(): {
  get(sessionId: string): UiPromptCacheUsage;
  record(sessionId: string, usage: TokenUsage | undefined): UiPromptCacheUsage;
} {
  const history = new Map<string, ModelUsageEntry[]>();
  function get(sessionId: string): UiPromptCacheUsage {
    const { accountedInputTokens, cacheReadTokens, cacheReadShare } =
      projectPromptCacheUsage(sessionId, history.get(sessionId) ?? []);
    return { sessionId, accountedInputTokens, cacheReadTokens, cacheReadShare };
  }
  return {
    get,
    record(
      sessionId: string,
      usage: TokenUsage | undefined,
    ): UiPromptCacheUsage {
      const entries = history.get(sessionId) ?? [];
      entries.push({ endedAt: entries.length, usage });
      history.set(sessionId, entries);
      return get(sessionId);
    },
  };
}
