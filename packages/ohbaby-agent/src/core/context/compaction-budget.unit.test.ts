import { expect, it } from "vitest";
import { compactionBudget } from "./compaction-policy.js";

const effort = {
  mode: "effort",
  wire: "openai",
  intent: {
    enabled: true,
    effort: "high",
    explicit: { enabled: true, effort: true },
  },
  capabilitySource: "test",
} as const;
it.each([
  [32768, 8192, 11252, 2813, 2813, 2813, 8192, 8192],
  [49152, 12288, 23540, 5885, 5885, 5885, 12288, 12288],
  [65536, 16384, 35828, 8957, 8957, 8957, 16384, 16384],
  [128000, 32000, 82676, 20669, 16384, 20000, 16384, 32000],
])(
  "scales the budget for a %i-token window",
  (
    window,
    output,
    available,
    quarter,
    bodyTarget,
    keepRecent,
    noThinking,
    thinking,
  ) => {
    for (const reasoning of [undefined, effort]) {
      expect(
        compactionBudget({
          window,
          output,
          margin: 1024,
          fixedWithInput: 12300,
          reasoning,
        }),
      ).toEqual({
        ordinaryInputBudget: window - output - 1024,
        available,
        quarter,
        bodyTarget,
        keepRecent,
        summaryOutput: reasoning ? thinking : noThinking,
        lookahead: bodyTarget,
        trailLimit: Math.floor(available / 8),
        error: undefined,
      });
    }
  },
);
it("returns zero history allowances when fixed overhead consumes the input budget", () => {
  expect(
    compactionBudget({
      window: 32768,
      output: 8192,
      margin: 1024,
      fixedWithInput: 24000,
    }),
  ).toMatchObject({
    available: 0,
    quarter: 0,
    bodyTarget: 0,
    keepRecent: 0,
    trailLimit: 0,
    lookahead: 0,
  });
});
it.each([
  [32000, 8192, 24576, 16384, false],
  [16384, 15360, 16384, 1024, false],
  [16384, 15361, 16384, 1023, true],
  [16384, 16000, 16384, 384, true],
  [8192, 16000, 8192, 0, true],
] as const)(
  "shares %i output tokens with a fixed thinking budget of %i",
  (output, budgetTokens, summaryOutput, bodyTarget, fails) => {
    const budget = compactionBudget({
      window: 128000,
      output,
      margin: 1024,
      fixedWithInput: 12300,
      reasoning: { ...effort, budgetTokens },
    });
    expect(budget).toMatchObject({ summaryOutput, bodyTarget });
    expect(Boolean(budget.error)).toBe(fails);
  },
);
