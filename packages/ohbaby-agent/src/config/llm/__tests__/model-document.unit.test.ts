import { describe, expect, it } from "vitest";
import { resolveEntryTokenLimits, type ModelEntry } from "../model-document.js";

const model: ModelEntry = { id: "fixture", model: "local", provider: "custom" };

describe("resolveEntryTokenLimits", () => {
  it.each([
    [16_384, 4_096],
    [65_536, 16_384],
    [128_000, 32_000],
    [131_072, 32_768],
    [1_000_000, 32_768],
  ])("defaults %i context tokens to %i output tokens", (context, output) => {
    expect(
      resolveEntryTokenLimits({ ...model, contextWindowTokens: context }),
    ).toEqual({
      effectiveContextWindowTokens: context,
      effectiveMaxOutputTokens: output,
    });
  });

  it("keeps an explicit output limit above the automatic default", () => {
    expect(
      resolveEntryTokenLimits({
        ...model,
        contextWindowTokens: 16_384,
        maxOutputTokens: 8_000,
      }),
    ).toEqual({
      effectiveContextWindowTokens: 16_384,
      effectiveMaxOutputTokens: 8_000,
    });
  });

  it("flags an explicit output limit that leaves no room for input", () => {
    expect(
      resolveEntryTokenLimits({
        ...model,
        contextWindowTokens: 16_384,
        maxOutputTokens: 32_768,
      }).tokenBudgetIssue,
    ).toEqual({
      code: "MODEL_TOKEN_LIMITS_INCOMPATIBLE",
      contextWindowTokens: 16_384,
      maxOutputTokens: 32_768,
    });
  });
});
