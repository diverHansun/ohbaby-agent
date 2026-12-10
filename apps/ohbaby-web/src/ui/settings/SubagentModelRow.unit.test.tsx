// @vitest-environment jsdom
import type {
  UiReasoningConfig,
  UiSettingsModel,
  UiSettingsModels,
} from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { SubagentModelRow } from "./SubagentModelRow.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
});

type View = UiSettingsModel["reasoning"];

const switchable: View = {
  status: "identified",
  mode: "effort",
  efforts: ["low", "medium", "high"],
  supportsDisabled: true,
  default: { enabled: true, effort: "medium" },
};
const alwaysOn: View = { ...switchable, supportsDisabled: false };
const binary: View = {
  status: "identified",
  mode: "binary",
  efforts: [],
  supportsDisabled: true,
  default: { enabled: true },
};
const binaryFixed: View = { ...binary, supportsDisabled: false };
const none: View = {
  status: "identified",
  mode: "none",
  efforts: [],
  supportsDisabled: false,
  default: {},
};
const unknown: View = { status: "unknown", efforts: [] };

function model(
  id: string,
  configurationComplete: boolean,
  extra: Partial<UiSettingsModel> = {},
): UiSettingsModel {
  return {
    id,
    provider: "openai",
    model: `model-${id}`,
    apiKeyConfigured: configurationComplete,
    configurationComplete,
    effectiveContextWindowTokens: 128_000,
    effectiveMaxOutputTokens: 8_000,
    contextDiscovery: { status: "identified" },
    reasoning: unknown,
    ...extra,
  };
}

/** Settings where the subagent uses entry `a`, with its own `own` choice. */
function using(
  entry: UiSettingsModel,
  own?: UiReasoningConfig,
  others: readonly UiSettingsModel[] = [],
): UiSettingsModels {
  return {
    active: null,
    subagent: {
      id: entry.id,
      model: entry.model,
      provider: entry.provider,
      configurationComplete: entry.configurationComplete,
      ...(own ? { reasoning: own } : {}),
    },
    models: [entry, ...others],
  };
}

interface Mounted {
  readonly container: HTMLDivElement;
  readonly select: ReturnType<typeof vi.fn>;
  readonly onSetup: ReturnType<typeof vi.fn>;
  readonly rerender: (models: UiSettingsModels) => void;
}

function mountRow(
  models: UiSettingsModels,
  selectImpl: () => Promise<unknown> = () => Promise.resolve(models),
): Mounted {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const select = vi.fn(selectImpl);
  const onSetup = vi.fn();
  const settings = { selectSubagentModel: select } as unknown as SettingsLayer;
  const render = (next: UiSettingsModels): void => {
    act(() => {
      root.render(
        <SubagentModelRow
          settings={settings}
          models={next}
          onSetup={onSetup}
          onMissing={() => undefined}
        />,
      );
    });
  };
  render(models);
  return { container, select, onSetup, rerender: render };
}

function thinking(container: HTMLElement): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(
    "[role='switch'][aria-label='Subagent Thinking']",
  );
}

function effort(container: HTMLElement): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>(
    "select[aria-label='Subagent Reasoning Effort']",
  );
}

function useDefault(container: HTMLElement): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Use model default",
  );
}

function options(control: HTMLSelectElement | null): string[] {
  return [...(control?.options ?? [])].map((option) => option.text);
}

async function click(element: HTMLElement | null | undefined): Promise<void> {
  await act(async () => {
    element?.click();
    await Promise.resolve();
  });
}

async function choose(
  control: HTMLSelectElement | null,
  value: string,
): Promise<void> {
  if (!control) throw new Error("select not found");
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

it("shows Needs setup for an incomplete subagent model and opens its editor", () => {
  const models: UiSettingsModels = {
    active: { id: "a", provider: "openai", model: "model-a" },
    subagent: {
      id: "b",
      provider: "openai",
      model: "model-b",
      configurationComplete: false,
    },
    models: [model("a", true), model("b", false)],
  };
  const { container, onSetup } = mountRow(models);
  const select = container.querySelector<HTMLSelectElement>(
    "select[aria-label='Subagent model']",
  );
  expect(select?.value).toBe("b");
  expect(select?.selectedOptions[0]?.textContent).toBe("model-b (needs setup)");
  expect(thinking(container)).toBeNull();
  const setup = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Needs setup",
  );
  act(() => {
    setup?.click();
  });
  expect(onSetup).toHaveBeenCalledWith("b");
});

it("shows only the model select for Follow chat (T1)", () => {
  const { container } = mountRow({
    active: null,
    subagent: null,
    models: [model("a", true, { reasoning: switchable })],
  });
  expect(
    container.querySelector<HTMLSelectElement>(
      "select[aria-label='Subagent model']",
    )?.value,
  ).toBe("");
  expect(thinking(container)).toBeNull();
  expect(effort(container)).toBeNull();
  expect(useDefault(container)).toBeUndefined();
});

describe("a switchable effort model", () => {
  const entry = model("a", true, {
    reasoning: switchable,
    reasoningDefault: { enabled: true, effort: "low" },
  });

  it("follows the entry with Model default and no Off (T2)", () => {
    const { container } = mountRow(using(entry));
    expect(thinking(container)?.getAttribute("aria-checked")).toBe("true");
    expect(effort(container)?.value).toBe("");
    expect(options(effort(container))).toEqual([
      "Model default (low)",
      "low",
      "medium",
      "high",
    ]);
    expect(useDefault(container)).toBeUndefined();
  });

  it("saves the whole preference when Thinking turns off and back on (T3, T4)", async () => {
    const { container, select, rerender } = mountRow(using(entry));
    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: false, effort: "low" },
    });

    rerender(using(entry, { enabled: false, effort: "low" }));
    expect(thinking(container)?.getAttribute("aria-checked")).toBe("false");
    expect(effort(container)).toBeNull();
    expect(useDefault(container)).toBeDefined();

    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: true, effort: "low" },
    });
    rerender(using(entry, { enabled: true, effort: "low" }));
    expect(effort(container)?.value).toBe("low");
    expect(useDefault(container)).toBeUndefined();
  });

  it("saves a chosen effort, and Model default follows the entry again (T6)", async () => {
    const { container, select } = mountRow(using(entry));
    await choose(effort(container), "high");
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: true, effort: "high" },
    });
    const own = mountRow(using(entry, { enabled: true, effort: "high" }));
    expect(effort(own.container)?.value).toBe("high");
    await choose(effort(own.container), "");
    expect(own.select).toHaveBeenLastCalledWith({ id: "a" });
  });

  it("uses the model default to clear an own Off (D7)", async () => {
    const { container, select } = mountRow(using(entry, { enabled: false }));
    await click(useDefault(container));
    expect(select).toHaveBeenLastCalledWith({ id: "a" });
  });
});

it("labels the first effort Model default (Off) when the entry has Thinking off (T5)", async () => {
  const entry = model("a", true, {
    reasoning: switchable,
    reasoningDefault: { enabled: false, effort: "high" },
  });
  const following = mountRow(using(entry));
  expect(thinking(following.container)?.getAttribute("aria-checked")).toBe(
    "false",
  );
  expect(effort(following.container)).toBeNull();

  await click(thinking(following.container));
  expect(following.select).toHaveBeenLastCalledWith({
    id: "a",
    reasoning: { enabled: true, effort: "high" },
  });
  following.rerender(using(entry, { enabled: true, effort: "high" }));
  const level = effort(following.container);
  expect(options(level)[0]).toBe("Model default (Off)");
  expect(options(level)).not.toContain("Model default (high)");
  expect(level?.value).toBe("high");

  await choose(level, "");
  expect(following.select).toHaveBeenLastCalledWith({ id: "a" });
  following.rerender(using(entry));
  expect(thinking(following.container)?.getAttribute("aria-checked")).toBe(
    "false",
  );
  expect(effort(following.container)).toBeNull();
  expect(useDefault(following.container)).toBeUndefined();
});

describe("controls per Thinking shape (T7)", () => {
  it("offers only the effort for an always-on model", () => {
    const { container } = mountRow(
      using(model("a", true, { reasoning: alwaysOn })),
    );
    expect(thinking(container)).toBeNull();
    expect(options(effort(container))[0]).toBe("Model default (medium)");
  });

  it("offers only the switch for a binary model and saves no effort", async () => {
    const entry = model("a", true, { reasoning: binary });
    const { container, select, rerender } = mountRow(using(entry));
    expect(effort(container)).toBeNull();
    expect(useDefault(container)).toBeUndefined();
    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: false },
    });
    rerender(using(entry, { enabled: false }));
    expect(thinking(container)?.getAttribute("aria-checked")).toBe("false");
    // D7: no effort select to pick Model default from.
    await click(useDefault(container));
    expect(select).toHaveBeenLastCalledWith({ id: "a" });
  });

  it.each([
    ["a binary model that can't turn off", binaryFixed],
    ["a model without thinking", none],
    ["an undetected model", unknown],
  ])("shows nothing for %s", (_name, view) => {
    const { container } = mountRow(
      using(model("a", true, { reasoning: view })),
    );
    expect(thinking(container)).toBeNull();
    expect(effort(container)).toBeNull();
  });

  it("keeps the levels while detection runs again", () => {
    const { container } = mountRow(
      using(
        model("a", true, { reasoning: { ...switchable, status: "detecting" } }),
      ),
    );
    expect(options(effort(container))).toContain("high");
  });
});

describe("saved subagent preferences (T8)", () => {
  const entry = model("a", true, { reasoning: switchable });

  it("shows a saved Off and a saved effort", () => {
    const off = mountRow(using(entry, { enabled: false }));
    expect(thinking(off.container)?.getAttribute("aria-checked")).toBe("false");
    expect(effort(off.container)).toBeNull();
    const high = mountRow(using(entry, { enabled: true, effort: "high" }));
    expect(thinking(high.container)?.getAttribute("aria-checked")).toBe("true");
    expect(effort(high.container)?.value).toBe("high");
  });

  it("turns a saved Off on with the capability default effort", async () => {
    const { container, select, rerender } = mountRow(
      using(entry, { enabled: false }),
    );
    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: true, effort: "medium" },
    });
    rerender(using(entry, { enabled: true, effort: "medium" }));
    expect(effort(container)?.value).toBe("medium");
  });

  it("shows a saved On without effort as the capability default", () => {
    const { container } = mountRow(using(entry, { enabled: true }));
    expect(effort(container)?.value).toBe("medium");
  });
});

describe("an effort the model no longer offers (T12)", () => {
  it("drops a stale own effort when Thinking turns on", async () => {
    const { container, select } = mountRow(
      using(model("a", true, { reasoning: switchable }), {
        enabled: false,
        effort: "xhigh",
      }),
    );
    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: true, effort: "medium" },
    });
  });

  it("drops a stale entry effort when Thinking turns on", async () => {
    const { container, select } = mountRow(
      using(
        model("a", true, {
          reasoning: switchable,
          reasoningDefault: { enabled: false, effort: "stale" },
        }),
      ),
    );
    await click(thinking(container));
    expect(select).toHaveBeenLastCalledWith({
      id: "a",
      reasoning: { enabled: true, effort: "medium" },
    });
  });

  it("marks a saved own effort as unavailable", () => {
    const { container } = mountRow(
      using(model("a", true, { reasoning: switchable }), {
        enabled: true,
        effort: "xhigh",
      }),
    );
    const level = effort(container);
    expect(level?.value).toBe("xhigh");
    expect(level?.selectedOptions[0]?.text).toBe("xhigh (unavailable)");
  });
});

it("turns a stale Off on where the model can't turn thinking off, then keeps it on (D8)", async () => {
  const entry = model("a", true, {
    reasoning: alwaysOn,
    reasoningDefault: { enabled: false },
  });
  const { container, select, rerender } = mountRow(using(entry));
  const toggle = thinking(container);
  expect(toggle?.getAttribute("aria-checked")).toBe("false");
  expect(toggle?.disabled).toBe(false);
  await click(toggle);
  expect(select).toHaveBeenLastCalledWith({
    id: "a",
    reasoning: { enabled: true, effort: "medium" },
  });
  rerender(using(entry, { enabled: true, effort: "medium" }));
  expect(thinking(container)?.getAttribute("aria-checked")).toBe("true");
  expect(thinking(container)?.disabled).toBe(true);
  expect(effort(container)?.value).toBe("medium");
});

it("shows only the switch for a subagent's own stale Off, which turns on once (D8)", async () => {
  const entry = model("a", true, { reasoning: alwaysOn });
  const { container, select, rerender } = mountRow(
    using(entry, { enabled: false }),
  );
  await click(thinking(container));
  expect(select).toHaveBeenLastCalledWith({
    id: "a",
    reasoning: { enabled: true, effort: "medium" },
  });
  rerender(using(entry, { enabled: true, effort: "medium" }));
  expect(thinking(container)).toBeNull();
  expect(effort(container)?.value).toBe("medium");
});

it("follows the new model's entry after a model change (T9)", async () => {
  const a = model("a", true, { reasoning: switchable });
  const b = model("b", true, { reasoning: binary });
  const { container, select } = mountRow(
    using(a, { enabled: true, effort: "high" }, [b]),
  );
  await choose(
    container.querySelector<HTMLSelectElement>(
      "select[aria-label='Subagent model']",
    ),
    "b",
  );
  expect(select).toHaveBeenLastCalledWith({ id: "b" });
});

describe("save failures (T11)", () => {
  const entry = model("a", true, { reasoning: switchable });

  it("disables the controls with a spinner while saving", async () => {
    let finish: () => void = () => undefined;
    const { container } = mountRow(
      using(entry),
      (): Promise<unknown> =>
        new Promise((resolve) => {
          finish = (): void => {
            resolve(undefined);
          };
        }),
    );
    await click(thinking(container));
    expect(
      container.querySelector("[aria-label='Saving subagent model']"),
    ).not.toBeNull();
    expect(thinking(container)?.getAttribute("aria-disabled")).toBe("true");
    expect(thinking(container)?.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(
      container.querySelector("[aria-label='Saving subagent model']"),
    ).toBeNull();
  });

  it("says why a rejected choice was not saved", async () => {
    const { container } = mountRow(using(entry), () =>
      Promise.reject(
        Object.assign(new Error("Is not valid"), {
          code: "VALIDATION_FAILED",
          status: 400,
        }),
      ),
    );
    await choose(effort(container), "high");
    expect(container.querySelector("[role='alert']")?.textContent).toBe(
      "Couldn't change the subagent model. Is not valid",
    );
    expect(effort(container)?.value).toBe("");
  });

  it("opens setup for an incomplete model", async () => {
    const { container, onSetup } = mountRow(using(entry), () =>
      Promise.reject(
        Object.assign(new Error("Incomplete"), {
          code: "MODEL_CONFIG_INCOMPLETE",
          status: 409,
        }),
      ),
    );
    await click(thinking(container));
    expect(onSetup).toHaveBeenCalledWith("a");
    expect(container.querySelector("[role='alert']")).toBeNull();
  });
});
