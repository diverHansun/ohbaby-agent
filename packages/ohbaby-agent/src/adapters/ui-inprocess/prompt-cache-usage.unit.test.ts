import { describe, expect, it } from "vitest";
import type { TokenUsage } from "ohbaby-llm";
import { projectPromptCacheUsage } from "./prompt-cache-usage.js";

describe("prompt cache usage", () => {
  it("weights the cumulative rate and displays an explicit zero separately from unknown", () => {
    const entries = [
      {
        endedAt: 1,
        requestId: "a",
        usage: usage({ cacheRead: 800, uncached: 200 }),
      },
      {
        endedAt: 2,
        requestId: "b",
        usage: usage({ cacheRead: 0, uncached: 2000 }),
      },
    ];
    expect(projectPromptCacheUsage("s", [...entries, entries[1]])).toEqual({
      sessionId: "s",
      accountedInputTokens: 3000,
      cacheReadTokens: 800,
      cacheReadShare: 800 / 3000,
      latestCacheReadShare: 0,
    });
    expect(
      projectPromptCacheUsage("s", [...entries, { endedAt: 2 }]),
    ).toMatchObject({
      accountedInputTokens: 3000,
      cacheReadShare: 800 / 3000,
      latestCacheReadShare: null,
    });
  });

  it("counts retained requests before the recent-history window of a long session", () => {
    const sample = usage({ cacheRead: 4, uncached: 6 });
    const entries = Array.from({ length: 5000 }, (_, index) => ({
      requestId: String(index),
      endedAt: index,
      usage: sample,
    }));
    expect(projectPromptCacheUsage("s", [...entries, ...entries])).toEqual({
      sessionId: "s",
      accountedInputTokens: 50000,
      cacheReadTokens: 20000,
      cacheReadShare: 0.4,
      latestCacheReadShare: 0.4,
    });
  });

  it("resolves the latest request by end time even when attempts overlap", () => {
    expect(
      projectPromptCacheUsage("s", [
        { endedAt: 5, usage: usage({ cacheRead: 10, uncached: 0 }) },
        { endedAt: 3 },
      ]),
    ).toMatchObject({ latestCacheReadShare: 1 });
    expect(projectPromptCacheUsage("s", [])).toMatchObject({
      cacheReadShare: null,
      latestCacheReadShare: null,
    });
  });

  it("treats zero total input and missing read observation as unknown", () => {
    for (const sample of [
      undefined,
      usage({ cacheRead: 0, uncached: 0 }),
      usage({ observedCacheRead: false }),
    ]) {
      expect(
        projectPromptCacheUsage("s", [{ endedAt: 1, usage: sample }]),
      ).toMatchObject({ accountedInputTokens: 0, latestCacheReadShare: null });
    }
  });

  it.each([
    { inputTokens: 999 },
    { inputTokens: -1 },
    { inputTokens: 1.5 },
    { outputTokens: -1 },
    { totalTokens: Number.NaN },
    { totalTokens: 1_011 },
    { inputBreakdown: breakdown({ cacheRead: -1, uncached: 1_001 }) },
    { inputBreakdown: breakdown({ cacheRead: 200.5, uncached: 799.5 }) },
    { inputBreakdown: breakdown({ cacheRead: Number.POSITIVE_INFINITY }) },
    { inputBreakdown: breakdown({ observedCacheRead: false }) },
  ])("rejects malformed or unreadable canonical usage %j", (overrides) => {
    expect(
      projectPromptCacheUsage("s", [
        { endedAt: 1, usage: { ...usage(), ...overrides } },
      ]),
    ).toMatchObject({ accountedInputTokens: 0, latestCacheReadShare: null });
  });
});

function usage(
  overrides: {
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly observedCacheRead?: boolean;
    readonly uncached?: number;
  } = {},
): TokenUsage {
  const inputBreakdown = breakdown(overrides);
  const inputTokens =
    inputBreakdown.uncached +
    inputBreakdown.cacheRead +
    inputBreakdown.cacheWrite;
  return {
    inputBreakdown,
    inputTokens,
    outputTokens: 10,
    totalTokens: inputTokens + 10,
  };
}

function breakdown(
  overrides: {
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
    readonly observedCacheRead?: boolean;
    readonly uncached?: number;
  } = {},
): NonNullable<TokenUsage["inputBreakdown"]> {
  return {
    cacheRead: overrides.cacheRead ?? 200,
    cacheWrite: overrides.cacheWrite ?? 0,
    observed: {
      cacheRead: overrides.observedCacheRead ?? true,
      cacheWrite: false,
    },
    uncached: overrides.uncached ?? 800,
  };
}
