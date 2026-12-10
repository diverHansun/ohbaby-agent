import { describe, expect, it } from "vitest";
import { modelProfileRouteKey } from "ohbaby-llm";
import {
  modelEntryNumericView,
  normalizeModelDocument,
  projectModelEntry,
  resolveEntryTokenLimits,
  type ModelEntry,
} from "../model-document.js";

const model: ModelEntry = { id: "fixture", model: "local", provider: "custom" };
const detected = {
  ...model,
  detectedContextWindowTokens: 128_000,
  detectedMaxOutputTokens: 16_384,
  detectedRouteKey: modelProfileRouteKey(model, model.provider),
};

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

  it("uses current output evidence for the runtime budget but keeps it out of the profile", () => {
    const projected = projectModelEntry(detected);
    expect(projected.maxOutputTokens).toBe(16_384);
    expect(projected).not.toHaveProperty("detectedMaxOutputTokens");
    expect(modelEntryNumericView(detected).detectedMaxOutputTokens).toBe(
      16_384,
    );
  });

  it("does not clamp a user override to the detected output limit", () => {
    expect(
      resolveEntryTokenLimits({ ...detected, maxOutputTokens: 32_000 }),
    ).toEqual({
      effectiveContextWindowTokens: 128_000,
      effectiveMaxOutputTokens: 32_000,
    });
  });

  it("ignores output evidence from another route", () => {
    const view = modelEntryNumericView({ ...detected, model: "other" });
    expect(view.detectedMaxOutputTokens).toBeUndefined();
    expect(view.effectiveMaxOutputTokens).toBe(32_768);
  });

  it.each([0, -1, 1.5, "16384", null])(
    "rejects invalid persisted output evidence %s",
    (value) => {
      expect(() =>
        normalizeModelDocument({
          schemaVersion: 2,
          models: [{ ...detected, detectedMaxOutputTokens: value }],
        }),
      ).toThrow(/invalid model token limit/i);
    },
  );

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
