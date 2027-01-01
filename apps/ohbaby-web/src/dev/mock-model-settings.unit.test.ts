import { expect, it } from "vitest";
import { createMockSettingsApi } from "./mock-settings.js";

const immediately = (): Promise<void> => Promise.resolve();

it("keeps an independent subagent choice and clears it when the model is deleted", async () => {
  const api = createMockSettingsApi("settings", immediately);
  await expect(
    api.selectSubagentModel({
      id: "m2",
      reasoning: { enabled: true, effort: "unsupported" },
    }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  const reasoning = { enabled: true, effort: "low" };
  const selected = await api.selectSubagentModel({ id: "m2", reasoning });
  expect(selected.active?.id).toBe("m1");
  expect(selected.subagent).toMatchObject({ id: "m2", reasoning });
  expect((await api.deleteModel("m2")).subagent).toBeNull();
});

it("keeps a cleanup notice across probes and label saves, then clears it on a manual reasoning choice", async () => {
  const api = createMockSettingsApi("settings", immediately);
  await api.probeModel("m6");
  const labelled = await api.updateModel("m6", { label: "Research" });
  expect(
    labelled.models.find((model) => model.id === "m6")?.reasoningNotice,
  ).toBe("unsupported-anthropic-effort-cleared");
  const selected = await api.updateModel("m6", {
    reasoning: { enabled: true, effort: "high" },
  });
  expect(
    selected.models.find((model) => model.id === "m6")?.reasoningNotice,
  ).toBeUndefined();
  expect(
    selected.models.find((model) => model.id === "m6")?.reasoningDefault,
  ).toEqual({ enabled: true, effort: "high" });
});

it("defaults the output of a small window to a quarter of it", async () => {
  const api = createMockSettingsApi("settings", immediately);
  const saved = await api.updateModel("m1", { contextWindowTokens: 16384 });
  const model = saved.models.find((entry) => entry.id === "m1");
  expect(model).toMatchObject({
    contextWindowTokens: 16384,
    effectiveContextWindowTokens: 16_384,
    effectiveMaxOutputTokens: 4_096,
  });
  expect(model).not.toHaveProperty("maxOutputTokens");
  expect(model).not.toHaveProperty("tokenBudgetIssue");
  // An explicit output limit still wins over the default.
  const explicit = await api.updateModel("m1", { maxOutputTokens: 8000 });
  expect(
    explicit.models.find((entry) => entry.id === "m1")
      ?.effectiveMaxOutputTokens,
  ).toBe(8000);
});

it("includes the safety reserve when marking an incompatible token budget", async () => {
  const api = createMockSettingsApi("settings", immediately);
  const invalid = await api.updateModel("m3", {
    contextWindowTokens: 33792,
    maxOutputTokens: 32768,
  });
  expect(
    invalid.models.find((model) => model.id === "m3")?.tokenBudgetIssue,
  ).toEqual({
    code: "MODEL_TOKEN_LIMITS_INCOMPATIBLE",
    contextWindowTokens: 33792,
    maxOutputTokens: 32768,
  });
  const valid = await api.updateModel("m3", { contextWindowTokens: 33793 });
  expect(
    valid.models.find((model) => model.id === "m3")?.tokenBudgetIssue,
  ).toBeUndefined();
});

it("sets, keeps and clears the auto compact window", async () => {
  const api = createMockSettingsApi("settings", immediately);
  const find = (
    settings: Awaited<ReturnType<typeof api.updateModel>>,
    id: string,
  ): unknown => settings.models.find((model) => model.id === id);
  const saved = await api.updateModel("m1", { autoCompactWindowTokens: 40000 });
  expect(find(saved, "m1")).toMatchObject({
    autoCompactWindowTokens: 40000,
    effectiveContextWindowTokens: 128_000,
  });
  const labelled = await api.updateModel("m1", { label: "Research" });
  expect(find(labelled, "m1")).toMatchObject({
    autoCompactWindowTokens: 40000,
  });
  const cleared = await api.updateModel("m1", {
    autoCompactWindowTokens: null,
  });
  expect(find(cleared, "m1")).not.toHaveProperty("autoCompactWindowTokens");
  const created = await api.createModel({
    provider: "acme",
    model: "acme-1",
    baseUrl: "https://acme.test/v1",
    interfaceProvider: "openai-compatible",
    autoCompactWindowTokens: 50000,
  });
  expect(
    created.models.find((model) => model.model === "acme-1"),
  ).toMatchObject({ autoCompactWindowTokens: 50000 });
});
