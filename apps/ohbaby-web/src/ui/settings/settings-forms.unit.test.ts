import type { UiSettingsModel, UiSettingsSearch } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import {
  EMPTY_MODEL_FORM,
  fieldErrorsFrom,
  groupModels,
  modelCreateRequest,
  modelFormFrom,
  modelFormSavable,
  modelPatchRequest,
  reasoningControlState,
  sameReasoning,
  subagentThinking,
  toggleThinking,
  tokenOverride,
  validateModelForm,
} from "./model-form.js";
import {
  searchErrorsFrom,
  searchFormFrom,
  searchUpdateRequest,
  validateSearchForm,
} from "./search-form.js";
import { secretPatch } from "./secret.js";

const saved: UiSettingsModel = {
  id: "m1",
  provider: "acme",
  model: "acme-1",
  label: "Work",
  baseUrl: "https://acme.test/v1",
  interfaceProvider: "openai-compatible",
  apiKeyEnv: "ACME_KEY",
  apiKeyConfigured: true,
  configurationComplete: true,
  contextWindowTokens: 128_000,
  maxOutputTokens: 8_000,
  effectiveContextWindowTokens: 128_000,
  effectiveMaxOutputTokens: 8_000,
  contextDiscovery: { status: "identified" },
  promptCache: "auto",
  reasoning: { status: "unknown", efforts: [] },
};

describe("model form", () => {
  it("maps the key's three states", () => {
    expect(secretPatch("keep")).toBeUndefined();
    expect(secretPatch("clear")).toBe("");
    expect(secretPatch({ replace: "new" })).toBe("new");
  });

  it("sends only changed fields, null for an emptied label and '' for Clear", () => {
    const base = modelFormFrom(saved);
    expect(modelPatchRequest(base, base)).toEqual({});
    expect(
      modelPatchRequest({ ...base, label: " ", secret: "clear" }, base),
    ).toEqual({ label: null, apiKey: "" });
    expect(
      modelPatchRequest(
        { ...base, model: "acme-2", contextWindowTokens: "64000" },
        base,
      ),
    ).toEqual({ model: "acme-2", contextWindowTokens: 64000 });
    // An unchanged replacement field is no change.
    expect(
      modelPatchRequest({ ...base, secret: { replace: "" } }, base),
    ).toEqual({});
  });

  it("leaves empty optional fields out of a new entry", () => {
    expect(
      modelCreateRequest({
        ...EMPTY_MODEL_FORM,
        provider: " acme ",
        model: "acme-1",
        baseUrl: "https://acme.test/v1",
      }),
    ).toEqual({
      provider: "acme",
      model: "acme-1",
      baseUrl: "https://acme.test/v1",
      interfaceProvider: "openai-compatible",
    });
  });

  it("blocks clearing a saved value that has no clear protocol", () => {
    const base = modelFormFrom(saved);
    const form = { ...base, apiKeyEnv: "" };
    expect(validateModelForm(form, base).apiKeyEnv).toContain(
      "can't be cleared",
    );
    expect(modelFormSavable(form, base, false)).toBe(false);
    expect(
      validateModelForm({ ...base, promptCache: "" }, base).promptCache,
    ).toBeDefined();
  });

  it("fills token fields with overrides only, never detected or effective values", () => {
    const automatic = modelFormFrom({
      ...saved,
      contextWindowTokens: undefined,
      maxOutputTokens: undefined,
      detectedContextWindowTokens: 1_000_000,
      effectiveContextWindowTokens: 1_000_000,
      effectiveMaxOutputTokens: 32_768,
    });
    expect(automatic.contextWindowTokens).toBe("");
    expect(automatic.maxOutputTokens).toBe("");
    // Only label changed: the detected context is not sent as an override.
    expect(
      modelPatchRequest({ ...automatic, label: "Home" }, automatic),
    ).toEqual({ label: "Home" });
    // Typing the detected number is still the user's override.
    expect(
      modelPatchRequest(
        { ...automatic, contextWindowTokens: "1000000" },
        automatic,
      ),
    ).toEqual({ contextWindowTokens: 1_000_000 });
  });

  it("reads a typed token override only when it can be sent", () => {
    expect(tokenOverride("")).toBeUndefined();
    expect(tokenOverride("  ")).toBeUndefined();
    expect(tokenOverride("16384")).toBe(16_384);
    expect(tokenOverride(" 16384 ")).toBe(16_384);
    for (const raw of ["0", "-1", "1.5", "1e3", "abc", "9007199254740992"])
      expect(tokenOverride(raw)).toBeUndefined();
  });

  it("clears token overrides with null and keeps Save off without changes", () => {
    const base = modelFormFrom(saved);
    expect(modelFormSavable(base, base, false)).toBe(false);
    const cleared = { ...base, contextWindowTokens: "", maxOutputTokens: " " };
    expect(validateModelForm(cleared, base)).toEqual({});
    expect(modelFormSavable(cleared, base, false)).toBe(true);
    expect(modelPatchRequest(cleared, base)).toEqual({
      contextWindowTokens: null,
      maxOutputTokens: null,
    });
    // Empty was empty: nothing to clear.
    const automatic = { ...base, contextWindowTokens: "", maxOutputTokens: "" };
    expect(modelPatchRequest(automatic, automatic)).toEqual({});
    expect(modelFormSavable(automatic, automatic, false)).toBe(false);
    expect(
      validateModelForm({ ...base, maxOutputTokens: "0" }, base)
        .maxOutputTokens,
    ).toBe("Must be a whole number greater than 0");
  });

  it.each(["[REDACTED]", "%5BREDACTED%5D"])(
    "requires a full replacement when editing a model URL containing %s",
    (mask) => {
      const base = modelFormFrom({
        ...saved,
        baseUrl: `https://acme.test/v1?token=${mask}`,
      });
      const changed = {
        ...base,
        baseUrl: `https://acme.test/v2?token=${mask}`,
      };
      expect(validateModelForm(changed, base).baseUrl).toEqual(
        expect.stringContaining("Replace the entire URL"),
      );
      expect(modelFormSavable(changed, base, false)).toBe(false);
      expect(validateModelForm(changed, null).baseUrl).toBeDefined();

      const relabeled = { ...base, label: "Personal" };
      expect(validateModelForm(relabeled, base)).toEqual({});
      expect(modelFormSavable(relabeled, base, false)).toBe(true);
      expect(modelPatchRequest(relabeled, base)).toEqual({ label: "Personal" });

      const replaced = { ...base, baseUrl: "https://new.test/v1" };
      expect(validateModelForm(replaced, base)).toEqual({});
      expect(modelFormSavable(replaced, base, false)).toBe(true);
      expect(validateModelForm({ ...base, baseUrl: "" }, base).baseUrl).toBe(
        "Required",
      );
    },
  );

  it("lets a completed Needs setup entry save without other changes", () => {
    const legacy = modelFormFrom({
      ...saved,
      configurationComplete: false,
      baseUrl: undefined,
      interfaceProvider: undefined,
    });
    expect(modelFormSavable(legacy, legacy, true)).toBe(false);
    const filled = {
      ...legacy,
      baseUrl: "https://acme.test/v1",
      interfaceProvider: "anthropic" as const,
    };
    expect(modelFormSavable(filled, legacy, true)).toBe(true);
    expect(modelPatchRequest(filled, legacy)).toEqual({
      baseUrl: "https://acme.test/v1",
      interfaceProvider: "anthropic",
    });
  });

  it("confirms a legacy entry without a credential reference as keyless", () => {
    const base = modelFormFrom({
      ...saved,
      apiKeyEnv: undefined,
      apiKeyConfigured: false,
      configurationComplete: false,
    });
    expect(modelFormSavable(base, base, true)).toBe(true);
    expect(modelPatchRequest(base, base, true)).toEqual({ apiKeyEnv: null });
    // Completed keyless entries still send only the user's changed fields.
    expect(modelPatchRequest(base, base, false)).toEqual({});
    expect(modelFormSavable(base, base, false)).toBe(false);
  });

  it("preserves an existing or newly supplied credential when completing setup", () => {
    const referenced = modelFormFrom(saved);
    expect(modelPatchRequest(referenced, referenced, true)).toEqual({});
    const keyless = { ...referenced, apiKeyEnv: "" };
    expect(
      modelPatchRequest({ ...keyless, apiKeyEnv: "NEW_KEY" }, keyless, true),
    ).toEqual({ apiKeyEnv: "NEW_KEY" });
    expect(
      modelPatchRequest(
        { ...keyless, secret: { replace: "new-key" } },
        keyless,
        true,
      ),
    ).toEqual({ apiKey: "new-key" });
    expect(
      modelPatchRequest({ ...keyless, secret: "clear" }, keyless, true),
    ).toEqual({ apiKey: "" });
  });

  it("puts server field errors under inputs and the rest beside Save", () => {
    expect(
      fieldErrorsFrom(
        [
          { path: ["baseUrl"], message: "Must be an http or https URL" },
          { path: ["nested", 0], message: "Is not valid" },
        ],
        "fallback",
      ),
    ).toEqual({
      baseUrl: "Must be an http or https URL",
      form: "nested.0: Is not valid",
    });
    expect(fieldErrorsFrom(undefined, "fallback")).toEqual({
      form: "fallback",
    });
  });

  it("groups by first appearance and keeps the server order", () => {
    const rows = [
      { ...saved, id: "1", provider: "b" },
      { ...saved, id: "2", provider: "a" },
      { ...saved, id: "3", provider: "b" },
    ];
    expect(
      groupModels(rows).map((group) => [
        group.provider,
        group.models.map((model) => model.id),
      ]),
    ).toEqual([
      ["b", ["1", "3"]],
      ["a", ["2"]],
    ]);
  });
});

describe("search form", () => {
  const settings: UiSettingsSearch = {
    provider: "tavily",
    apiKeyEnv: "TAVILY_API_KEY",
    apiKeyConfigured: true,
    baseUrl: "https://search.test",
    defaults: {
      searchDepth: "basic",
      maxResults: 5,
      topic: "general",
      timeout: 60,
    },
  };

  it("sends only changed fields and null for an emptied Base URL", () => {
    const base = searchFormFrom(settings);
    expect(searchUpdateRequest(base, base)).toEqual({});
    expect(
      searchUpdateRequest(
        { ...base, baseUrl: "", timeout: "120", secret: { replace: "k" } },
        base,
      ),
    ).toEqual({ apiKey: "k", baseUrl: null, defaults: { timeout: 120 } });
  });

  it.each(["[REDACTED]", "%5BREDACTED%5D"])(
    "requires a full replacement when editing a search URL containing %s",
    (mask) => {
      const base = searchFormFrom({
        ...settings,
        baseUrl: `https://search.test/v1?token=${mask}`,
      });
      const changed = {
        ...base,
        baseUrl: `https://search.test/v2?token=${mask}`,
      };
      expect(validateSearchForm(changed, base).baseUrl).toEqual(
        expect.stringContaining("Replace the entire URL"),
      );

      const timed = { ...base, timeout: "120" };
      expect(validateSearchForm(timed, base)).toEqual({});
      expect(searchUpdateRequest(timed, base)).toEqual({
        defaults: { timeout: 120 },
      });

      const replaced = { ...base, baseUrl: "https://new.test/search" };
      expect(validateSearchForm(replaced, base)).toEqual({});
      expect(searchUpdateRequest(replaced, base)).toEqual({
        baseUrl: "https://new.test/search",
      });
      const cleared = { ...base, baseUrl: "" };
      expect(validateSearchForm(cleared, base)).toEqual({});
      expect(searchUpdateRequest(cleared, base)).toEqual({ baseUrl: null });
    },
  );

  it("checks the server's ranges", () => {
    const base = searchFormFrom(settings);
    expect(
      validateSearchForm({ ...base, maxResults: "21", timeout: "0" }, base),
    ).toEqual({
      maxResults: "Must be a whole number from 1 to 20",
      timeout: "Must be a whole number from 1 to 600",
    });
  });

  it("maps nested default paths to their fields", () => {
    expect(
      searchErrorsFrom(
        [{ path: ["defaults", "timeout"], message: "Must be at most 600" }],
        "fallback",
      ),
    ).toEqual({ timeout: "Must be at most 600" });
  });
});

describe("Thinking and Reasoning Effort (D5, D2)", () => {
  type View = UiSettingsModel["reasoning"];
  const switchable: View = {
    status: "identified",
    mode: "effort",
    supportsDisabled: true,
    efforts: ["low", "high", "xhigh"],
    default: { enabled: true, effort: "high" },
  };

  it.each<[string, View, UiSettingsModel["reasoningDefault"], object]>([
    [
      "an effort model that can turn off",
      switchable,
      undefined,
      { showSwitch: true, thinkingOn: true, showEffort: true },
    ],
    [
      "the same model with Thinking off",
      switchable,
      { enabled: false, effort: "high" },
      { showSwitch: true, thinkingOn: false, showEffort: false },
    ],
    [
      "an always-on effort model (T12)",
      { ...switchable, supportsDisabled: false },
      undefined,
      { showSwitch: false, thinkingOn: true, showEffort: true },
    ],
    [
      "a binary model (T12)",
      { ...switchable, mode: "binary", efforts: [] },
      undefined,
      { showSwitch: true, showEffort: false, efforts: [] },
    ],
    [
      "a model without thinking (T12)",
      { status: "identified", mode: "none", efforts: [], default: {} },
      undefined,
      { showSwitch: false, showEffort: false },
    ],
    [
      "unknown capability (T12)",
      { status: "unknown", efforts: [] },
      { enabled: false },
      { showSwitch: false, showEffort: false },
    ],
    [
      "a stale Off on a model that can't turn off (T24)",
      { ...switchable, supportsDisabled: false },
      { enabled: false },
      { showSwitch: true, thinkingOn: false, showEffort: false },
    ],
    [
      "known levels while detecting again",
      { ...switchable, status: "detecting" },
      undefined,
      { showSwitch: true, showEffort: true, efforts: switchable.efforts },
    ],
  ])("shows %s", (_name, view, saved, expected) => {
    expect(reasoningControlState(view, saved)).toMatchObject(expected);
  });

  it("keeps the switch for a stale Off while the draft turns it on (T24)", () => {
    const view = { ...switchable, supportsDisabled: false };
    expect(reasoningControlState(view, { enabled: false }, null)).toMatchObject(
      { showSwitch: true, thinkingOn: true, showEffort: true },
    );
  });

  it("marks an effort the identified model no longer offers", () => {
    expect(
      reasoningControlState(switchable, { effort: "max" }).unavailableEffort,
    ).toBe("max");
    expect(
      reasoningControlState(switchable, { enabled: false, effort: "max" })
        .unavailableEffort,
    ).toBeUndefined();
  });

  it("remembers the effort across Off and On, dropping one no longer offered (T8)", () => {
    const efforts = ["low", "high", "xhigh"];
    const off = toggleThinking(
      { enabled: true, effort: "xhigh" },
      false,
      efforts,
    );
    expect(off).toEqual({ enabled: false, effort: "xhigh" });
    expect(toggleThinking(off, true, efforts)).toEqual({
      enabled: true,
      effort: "xhigh",
    });
    expect(toggleThinking(null, false, efforts)).toEqual({ enabled: false });
    expect(toggleThinking({ enabled: false }, true, efforts)).toBeNull();
    expect(
      toggleThinking({ enabled: false, effort: "xhigh" }, true, ["low"]),
    ).toBeNull();
  });

  it("treats an explicit On without an effort as the model default", () => {
    expect(sameReasoning({ enabled: true }, null)).toBe(true);
    expect(sameReasoning({ enabled: false }, null)).toBe(false);
    expect(
      sameReasoning({ effort: "low" }, { enabled: true, effort: "low" }),
    ).toBe(true);
  });

  it("saves the whole subagent preference when its switch flips (D3, T12)", () => {
    expect(subagentThinking(switchable, "low", false)).toEqual({
      enabled: false,
      effort: "low",
    });
    expect(subagentThinking(switchable, "xhigh", true)).toEqual({
      enabled: true,
      effort: "xhigh",
    });
    // An effort no longer offered falls back to the capability default.
    expect(subagentThinking(switchable, "max", true)).toEqual({
      enabled: true,
      effort: "high",
    });
    expect(subagentThinking(switchable, undefined, true)).toEqual({
      enabled: true,
      effort: "high",
    });
    expect(
      subagentThinking({ ...switchable, default: {} }, "max", true),
    ).toEqual({ enabled: true });
    // Binary models reject an explicit effort.
    expect(
      subagentThinking(
        { ...switchable, mode: "binary", efforts: [], default: {} },
        "high",
        false,
      ),
    ).toEqual({ enabled: false });
  });
});
