// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiSettingsModel } from "ohbaby-sdk";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import type { SettingsLayer } from "../../runtime/settings-layer.js";
import { ModelEditor } from "./ModelEditor.js";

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

const LABEL = "Auto compact window";
const CUSTOM = "Custom auto compact window in tokens";
const SMALL = "A small window may cause frequent compaction.";

/** An entry with a detected context window; `undefined` detects nothing. */
function model(
  detected: number | undefined,
  autoCompactWindowTokens?: number,
): UiSettingsModel {
  return {
    id: "compact",
    provider: "custom",
    model: "compact-model",
    baseUrl: "https://model.invalid/v1",
    interfaceProvider: "openai-compatible",
    apiKeyConfigured: false,
    configurationComplete: true,
    ...(detected === undefined
      ? {}
      : { detectedContextWindowTokens: detected }),
    ...(autoCompactWindowTokens === undefined
      ? {}
      : { autoCompactWindowTokens }),
    effectiveContextWindowTokens: detected ?? 1_000_000,
    effectiveMaxOutputTokens: 32_768,
    contextDiscovery: { status: detected ? "identified" : "unknown" },
    reasoning: { status: "unknown", efforts: [] },
  };
}

interface Editor {
  readonly updateModel: Mock<SettingsLayer["updateModel"]>;
  readonly createModel: Mock<SettingsLayer["createModel"]>;
  rerender(entry: UiSettingsModel): Promise<void>;
}

/** `null` opens Add model. */
async function open(entry: UiSettingsModel | null): Promise<Editor> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const empty = { active: null, subagent: null, models: [] };
  const updateModel = vi
    .fn<SettingsLayer["updateModel"]>()
    .mockResolvedValue(empty);
  const createModel = vi
    .fn<SettingsLayer["createModel"]>()
    .mockResolvedValue(empty);
  const settings = { updateModel, createModel } as unknown as SettingsLayer;
  const render = (next: UiSettingsModel | null): Promise<void> =>
    act(async () => {
      root.render(
        <ModelEditor
          entry={next ?? undefined}
          settings={settings}
          models={{ ...empty, models: next ? [next] : [] }}
          onBack={() => undefined}
          onSaved={() => undefined}
          onMissing={() => undefined}
        />,
      );
      await Promise.resolve();
    });
  await render(entry);
  await click("More options");
  return { updateModel, createModel, rerender: render };
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (control) => control.textContent.trim() === label,
  );
  if (!found) throw new Error(`Missing ${label} button`);
  return found;
}

async function click(label: string): Promise<void> {
  await act(async () => {
    button(label).click();
    await Promise.resolve();
  });
}

function labelled(label: string): HTMLElement | null {
  const row = [...document.querySelectorAll("label")].find(
    (element) => element.firstChild?.textContent === label,
  );
  return row ? document.getElementById(row.htmlFor) : null;
}

function select(): HTMLSelectElement {
  const control = labelled(LABEL);
  if (!(control instanceof HTMLSelectElement))
    throw new Error("Missing auto compact select");
  return control;
}

function customInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    `input[aria-label="${CUSTOM}"]`,
  );
}

async function choose(value: string): Promise<void> {
  await act(async () => {
    select().value = value;
    select().dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

async function type(control: HTMLElement | null, value: string): Promise<void> {
  if (!(control instanceof HTMLInputElement)) throw new Error("Missing input");
  await act(async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    );
    // eslint-disable-next-line @typescript-eslint/unbound-method -- Use the native setter so React receives the controlled input event.
    const setter = descriptor?.set;
    if (!setter) throw new Error("Missing native value setter");
    Reflect.apply(setter, control, [value]);
    control.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}

const options = (): string[] =>
  [...select().options].map((option) => option.text);
/** The notes and error the select points at. */
const description = (): string =>
  (select().getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");

it.each([
  { detected: 256_000, shown: ["Auto", "Custom"], trigger: "230,400" },
  { detected: 300_000, shown: ["Auto", "Custom"], trigger: "270,000" },
  { detected: 300_001, shown: ["Auto", "300K", "Custom"], trigger: "270,001" },
  { detected: 600_000, shown: ["Auto", "300K", "Custom"], trigger: "540,000" },
  {
    detected: 1_000_000,
    shown: ["Auto", "300K", "600K", "Custom"],
    trigger: "900,000",
  },
])(
  "offers $shown for a $detected context window",
  async ({ detected, shown, trigger }) => {
    await open(model(detected));
    expect(select().value).toBe("auto");
    expect(options()).toEqual(shown);
    expect(description()).toContain(`Compacts at ${trigger} tokens`);
    expect(description()).not.toContain("unknown");
    expect(customInput()).toBeNull();
    expect(button("Save").disabled).toBe(true);
  },
);

it("offers no presets for an unknown window and names the default it uses", async () => {
  await open(model(undefined));
  expect(options()).toEqual(["Auto", "Custom"]);
  expect(description()).toContain("Using the default of 1,000,000");
  // A typed context window is known at once.
  await type(labelled("Context window"), "400000");
  expect(options()).toEqual(["Auto", "300K", "Custom"]);
  expect(description()).not.toContain("default");
  expect(description()).toContain("360,000");
});

it("drops the detected window, and its presets, once the route changes", async () => {
  await open(model(1_000_000));
  await type(labelled("Model"), "other-model");
  expect(options()).toEqual(["Auto", "Custom"]);
  expect(description()).toContain("Using the default of 1,000,000");
});

it("saves a preset and shows it again when reopened", async () => {
  const editor = await open(model(1_000_000));
  await choose("300000");
  expect(customInput()).toBeNull();
  expect(description()).toContain("270,000");
  await click("Save");
  expect(editor.updateModel).toHaveBeenCalledWith("compact", {
    autoCompactWindowTokens: 300_000,
  });
  document.body.replaceChildren();
  await open(model(1_000_000, 300_000));
  expect(select().value).toBe("300000");
});

it("removes the saved window when Auto is chosen", async () => {
  const editor = await open(model(1_000_000, 450_000));
  expect(select().value).toBe("custom");
  expect(customInput()?.value).toBe("450000");
  await choose("auto");
  expect(customInput()).toBeNull();
  await click("Save");
  expect(editor.updateModel).toHaveBeenCalledWith("compact", {
    autoCompactWindowTokens: null,
  });
});

it("requires a Custom number, warns about small ones and saves it", async () => {
  const editor = await open(model(1_000_000));
  await choose("custom");
  expect(description()).toContain("Required");
  expect(description()).toContain(SMALL);
  expect(button("Save").disabled).toBe(true);
  await type(customInput(), "40001");
  expect(description()).toContain("36,001");
  expect(description()).toContain(SMALL);
  expect(customInput()?.hasAttribute("aria-invalid")).toBe(false);
  await type(customInput(), "");
  expect(customInput()?.getAttribute("aria-invalid")).toBe("true");
  expect(button("Save").disabled).toBe(true);
  await type(customInput(), " 40001 ");
  await click("Save");
  expect(editor.updateModel).toHaveBeenCalledWith("compact", {
    autoCompactWindowTokens: 40_001,
  });
});

it("stays on Custom while a preset's number is typed or edited", async () => {
  await open(model(1_000_000, 300_000));
  await choose("custom");
  expect(customInput()?.value).toBe("300000");
  expect(button("Save").disabled).toBe(true);
  await type(customInput(), "600000");
  expect(select().value).toBe("custom");
  expect(button("Save").disabled).toBe(false);
});

it("focuses and selects the number only when Custom is chosen", async () => {
  await open(model(1_000_000, 450_000));
  expect(customInput()).not.toBeNull();
  expect(document.activeElement).not.toBe(customInput());
  const menu = select();
  await choose("300000");
  expect(customInput()).toBeNull();
  await choose("custom");
  // The same select stays in place, so its menu and focus are not reset.
  expect(select()).toBe(menu);
  expect(options()).toEqual(["Auto", "300K", "600K", "Custom"]);
  const control = customInput();
  expect(document.activeElement).toBe(control);
  expect(control?.selectionStart).toBe(0);
  expect(control?.selectionEnd).toBe("300000".length);
  // Typing must not select the text again.
  await type(control, "3000001");
  expect(customInput()).toBe(control);
  expect(control?.selectionStart).toBe(control?.selectionEnd);
});

it("does not take focus when a narrower window turns a preset into Custom", async () => {
  await open(model(1_000_000, 600_000));
  const context = labelled("Context window");
  context?.focus();
  await type(context, "400000");
  expect(select().value).toBe("custom");
  expect(document.activeElement).toBe(context);
});

it("keeps Custom open when a saved custom number is emptied", async () => {
  const editor = await open(model(1_000_000, 450_000));
  await type(customInput(), "");
  expect(select().value).toBe("custom");
  expect(description()).toContain("Required");
  await click("Save");
  expect(editor.updateModel).not.toHaveBeenCalled();
});

it.each(["0", "-1", "1.5", "1e3", "abc", "9007199254740992"])(
  "blocks Save for a Custom value of %s",
  async (raw) => {
    await open(model(undefined));
    await choose("custom");
    await type(customInput(), raw);
    expect(customInput()?.value).toBe(raw);
    expect(description()).toMatch(/whole number|too large/i);
    expect(description()).not.toContain("Compacts at");
    expect(button("Save").disabled).toBe(true);
  },
);

it("requires a new value below the known window and points to Auto", async () => {
  await open(model(256_000));
  await choose("custom");
  for (const raw of ["256000", "256001"]) {
    await type(customInput(), raw);
    expect(description()).toContain("Must be less than 256,000.");
    expect(description()).toContain("choose Auto");
    expect(button("Save").disabled).toBe(true);
  }
  await type(customInput(), "255999");
  expect(button("Save").disabled).toBe(false);
});

it("rechecks a chosen preset when the context window is lowered", async () => {
  await open(model(1_000_000));
  await choose("600000");
  await type(labelled("Context window"), "400000");
  expect(select().value).toBe("custom");
  expect(description()).toContain("Must be less than 400,000.");
  expect(button("Save").disabled).toBe(true);
  await type(labelled("Context window"), "800000");
  expect(select().value).toBe("600000");
  expect(button("Save").disabled).toBe(false);
});

it("keeps a saved value above a shrunken window while other fields are saved", async () => {
  const editor = await open(model(256_000, 600_000));
  expect(select().value).toBe("custom");
  expect(customInput()?.value).toBe("600000");
  expect(description()).toContain("256,000 applies");
  expect(description()).toContain("230,400");
  // The window growing back brings the preset back.
  await editor.rerender(model(1_000_000, 600_000));
  expect(select().value).toBe("600000");
  expect(description()).not.toContain("applies");
  await editor.rerender(model(256_000, 600_000));
  await type(labelled("Label"), "Research");
  await click("Save");
  expect(editor.updateModel).toHaveBeenCalledWith("compact", {
    label: "Research",
  });
});

it.each([
  { choice: "auto", sent: {} },
  { choice: "300000", sent: { autoCompactWindowTokens: 300_000 } },
])("creates a model with $choice", async ({ choice, sent }) => {
  const editor = await open(null);
  await type(labelled("Provider"), "custom");
  await type(labelled("Model"), "new-model");
  await type(labelled("Base URL"), "https://model.invalid/v1");
  await type(labelled("Context window"), "1000000");
  await choose(choice);
  await click("Save");
  expect(editor.createModel).toHaveBeenCalledWith({
    provider: "custom",
    model: "new-model",
    baseUrl: "https://model.invalid/v1",
    interfaceProvider: "openai-compatible",
    contextWindowTokens: 1_000_000,
    ...sent,
  });
});

it("shows a server error for the field and opens More options", async () => {
  const editor = await open(model(1_000_000));
  await choose("300000");
  await click("More options");
  editor.updateModel.mockRejectedValueOnce(
    Object.assign(new Error("Invalid settings"), {
      name: "DaemonRequestError",
      code: "VALIDATION_FAILED",
      status: 400,
      fields: [{ path: ["autoCompactWindowTokens"], message: "Rejected" }],
    }),
  );
  await click("Save");
  expect(description()).toContain("Rejected");
});
