// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { UiSettingsModel } from "ohbaby-sdk";
import { afterEach, expect, it, vi, type Mock } from "vitest";
import { DETECTED_OUTPUT_LIMITS } from "../../runtime/model-limits.test-support.js";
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

const entry: UiSettingsModel = {
  id: "numeric",
  provider: "custom",
  model: "numeric-model",
  baseUrl: "https://model.invalid/v1",
  interfaceProvider: "openai-compatible",
  apiKeyConfigured: false,
  configurationComplete: true,
  contextWindowTokens: 128000,
  maxOutputTokens: 4096,
  effectiveContextWindowTokens: 128000,
  effectiveMaxOutputTokens: 4096,
  contextDiscovery: { status: "unknown" },
  reasoning: { status: "unknown", efforts: [] },
};
const fields = [
  { label: "Context window", key: "contextWindowTokens" },
  { label: "Max output", key: "maxOutputTokens" },
] as const;

/** `null` opens Add model. */
async function renderModelEditor(
  saved: UiSettingsModel | null = entry,
): Promise<{
  field(label: string): HTMLInputElement;
  save(): HTMLButtonElement;
  updateModel: Mock<SettingsLayer["updateModel"]>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const updateModel = vi
    .fn<SettingsLayer["updateModel"]>()
    .mockResolvedValue({ active: null, subagent: null, models: [] });
  const settings = { updateModel } as unknown as SettingsLayer;
  await act(async () => {
    root.render(
      <ModelEditor
        entry={saved ?? undefined}
        settings={settings}
        models={{ active: null, subagent: null, models: saved ? [saved] : [] }}
        onBack={() => undefined}
        onSaved={() => undefined}
        onMissing={() => undefined}
      />,
    );
    await Promise.resolve();
  });
  const button = (label: string): HTMLButtonElement => {
    const found = [...container.querySelectorAll("button")].find(
      (control) => control.textContent.trim() === label,
    );
    if (!found) throw new Error(`Missing ${label} button`);
    return found;
  };
  await act(async () => {
    button("More options").click();
    await Promise.resolve();
  });
  const field = (label: string): HTMLInputElement => {
    const row = [...container.querySelectorAll("label")].find(
      (element) => element.firstChild?.textContent === label,
    );
    const control = row ? document.getElementById(row.htmlFor) : null;
    if (!(control instanceof HTMLInputElement))
      throw new Error(`Missing ${label} input`);
    return control;
  };
  const save = (): HTMLButtonElement => button("Save");
  return { field, save, updateModel };
}

/** Native input events carry the browser's raw typed or pasted value. */
async function input(control: HTMLInputElement, value: string): Promise<void> {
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
async function clickSave(
  editor: Awaited<ReturnType<typeof renderModelEditor>>,
): Promise<void> {
  await act(async () => {
    editor.save().click();
    await Promise.resolve();
  });
}

it.each(fields)(
  "uses a text input with numeric keyboard and a positive integer pattern for $label",
  async ({ label }) => {
    const editor = await renderModelEditor();
    const control = editor.field(label);
    expect(control.type).toBe("text");
    expect(control.inputMode).toBe("numeric");
    expect(control.pattern).toBe("[1-9][0-9]*");
  },
);

it.each(
  fields.flatMap((field) =>
    ["-1", "0", "1.5", "1e3", "abc", "9007199254740992"].map((raw) => ({
      ...field,
      raw,
    })),
  ),
)(
  "keeps raw $raw visible in $label and blocks Save",
  async ({ label, raw }) => {
    const editor = await renderModelEditor();
    const control = editor.field(label);
    await input(control, raw);
    expect(control.value).toBe(raw);
    expect(control.getAttribute("aria-invalid")).toBe("true");
    const description = control.getAttribute("aria-describedby");
    expect(
      description && document.getElementById(description)?.textContent,
    ).toMatch(/whole number|too large/i);
    expect(editor.save().disabled).toBe(true);
    await clickSave(editor);
    expect(editor.updateModel).not.toHaveBeenCalled();
  },
);

it.each(fields)(
  "accepts 32768 in $label and submits a numeric override",
  async ({ label, key }) => {
    const editor = await renderModelEditor();
    await input(editor.field(label), "abc");
    expect(editor.save().disabled).toBe(true);
    await input(editor.field(label), "32768");
    expect(editor.field(label).value).toBe("32768");
    expect(editor.field(label).hasAttribute("aria-invalid")).toBe(false);
    expect(editor.save().disabled).toBe(false);
    await clickSave(editor);
    expect(editor.updateModel).toHaveBeenCalledTimes(1);
    expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
      [key]: 32768,
    });
  },
);

it.each(fields)(
  "permits empty $label and submits null to clear its saved override",
  async ({ label, key }) => {
    const editor = await renderModelEditor();
    await input(editor.field(label), "");
    expect(editor.field(label).value).toBe("");
    expect(editor.field(label).hasAttribute("aria-invalid")).toBe(false);
    expect(editor.save().disabled).toBe(false);
    await clickSave(editor);
    expect(editor.updateModel).toHaveBeenCalledTimes(1);
    expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
      [key]: null,
    });
  },
);

it("keeps both automatic numeric fields empty and omits them from an unrelated edit", async () => {
  const {
    contextWindowTokens: _context,
    maxOutputTokens: _output,
    ...automatic
  } = entry;
  const editor = await renderModelEditor(automatic);
  expect(editor.field("Context window").value).toBe("");
  expect(editor.field("Max output").value).toBe("");
  // Empty fields show the value they use; nothing was detected here.
  expect(editor.field("Context window").placeholder).toBe(
    "1,000,000 (default)",
  );
  expect(editor.field("Max output").placeholder).toBe("32,768 (default)");
  expect(editor.save().disabled).toBe(true);
  await input(editor.field("Label"), "Research");
  expect(editor.save().disabled).toBe(false);
  await clickSave(editor);
  expect(editor.updateModel).toHaveBeenCalledTimes(1);
  expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
    label: "Research",
  });
});

const CONTEXT_HINT = "No context reported. Enter your server’s context window.";
const {
  contextWindowTokens: _savedContext,
  ...automaticContext
}: UiSettingsModel = entry;
const contextHintShown = (): boolean =>
  [...document.querySelectorAll(".ohb-field-note")].some(
    (note) => note.textContent === CONTEXT_HINT,
  );

it.each([
  {
    id: "W1",
    saved: {
      ...automaticContext,
      contextDiscovery: { status: "unknown", reason: "missing-fields" },
    },
    shown: true,
  },
  { id: "W2", saved: entry, shown: false },
  {
    id: "W3",
    saved: {
      ...automaticContext,
      detectedContextWindowTokens: 262_144,
      contextDiscovery: { status: "identified" },
    },
    shown: false,
    placeholder: "262,144 (detected)",
  },
  {
    id: "W4",
    saved: { ...automaticContext, contextDiscovery: { status: "detecting" } },
    shown: false,
  },
  {
    id: "W5 authentication",
    saved: {
      ...automaticContext,
      contextDiscovery: { status: "unknown", reason: "authentication" },
    },
    shown: false,
    note: "Context window: Check API key.",
  },
  {
    id: "W5 rate limit",
    saved: {
      ...automaticContext,
      contextDiscovery: { status: "unknown", reason: "rate-limit" },
    },
    shown: false,
    note: "Context window: Rate limited. Try again.",
  },
  {
    id: "W7",
    saved: { ...automaticContext, contextDiscovery: { status: "unknown" } },
    shown: true,
  },
  {
    id: "W8",
    saved: {
      ...automaticContext,
      contextDiscovery: { status: "unknown", reason: "model-not-found" },
    },
    shown: true,
  },
] satisfies readonly {
  id: string;
  saved: UiSettingsModel;
  shown: boolean;
  placeholder?: string;
  note?: string;
}[])(
  "$id: shows the context hint only when the endpoint reported none: $shown",
  async ({ saved, shown, ...expected }) => {
    const editor = await renderModelEditor(saved);
    expect(contextHintShown()).toBe(shown);
    if ("placeholder" in expected)
      expect(editor.field("Context window").placeholder).toBe(
        expected.placeholder,
      );
    if ("note" in expected)
      expect(document.body.textContent).toContain(expected.note);
  },
);

it("W6: hides the context hint while adding a model", async () => {
  await renderModelEditor(null);
  expect(contextHintShown()).toBe(false);
});

it.each([
  { label: "Provider", value: "other" },
  { label: "Model", value: "other-model" },
  { label: "Base URL", value: "https://other.invalid/v1" },
  { label: "Protocol", value: "anthropic" },
])(
  "W6: hides the context hint once $label changes",
  async ({ label, value }) => {
    const editor = await renderModelEditor(automaticContext);
    expect(contextHintShown()).toBe(true);
    if (label === "Protocol") {
      const row = [...document.querySelectorAll("label")].find(
        (element) => element.textContent === label,
      );
      const select = row ? document.getElementById(row.htmlFor) : null;
      if (!(select instanceof HTMLSelectElement))
        throw new Error("Missing Protocol select");
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      });
    } else await input(editor.field(label), value);
    expect(contextHintShown()).toBe(false);
  },
);

// T10: Max output previews the default for the context window in effect,
// before anything is saved.
const {
  contextWindowTokens: _overrideContext,
  maxOutputTokens: _overrideOutput,
  ...automaticEntry
}: UiSettingsModel = entry;

it("T10: previews Max output from the typed context window before saving", async () => {
  const editor = await renderModelEditor(automaticEntry);
  const context = editor.field("Context window");
  const output = editor.field("Max output");
  expect(output.placeholder).toBe("32,768 (default)");
  await input(context, "16384");
  expect(output.placeholder).toBe("4,096 (default)");
  // Nothing was saved: the override is only in the form.
  expect(editor.updateModel).not.toHaveBeenCalled();
  await input(context, "");
  expect(output.placeholder).toBe("32,768 (default)");
  await input(context, " 16384 ");
  expect(output.placeholder).toBe("4,096 (default)");
  await clickSave(editor);
  expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
    contextWindowTokens: 16384,
  });
});

it("T10: previews Max output from the detected context window", async () => {
  const editor = await renderModelEditor({
    ...automaticEntry,
    detectedContextWindowTokens: 65_536,
    contextDiscovery: { status: "identified" },
  });
  const context = editor.field("Context window");
  const output = editor.field("Max output");
  expect(output.placeholder).toBe("16,384 (default)");
  await input(context, "16384");
  expect(output.placeholder).toBe("4,096 (default)");
  await input(context, "");
  expect(output.placeholder).toBe("16,384 (default)");
  // A route change drops the detection; the typed value still wins.
  await input(editor.field("Model"), "other-model");
  expect(output.placeholder).toBe("32,768 (default)");
  await input(context, "16384");
  expect(output.placeholder).toBe("4,096 (default)");
});

it("restores detected output text when an override is cleared", async () => {
  const editor = await renderModelEditor({
    ...entry,
    ...DETECTED_OUTPUT_LIMITS,
    effectiveMaxOutputTokens: 4_096,
  });
  const output = editor.field("Max output");
  expect(output.value).toBe("4096");
  await input(output, "");
  expect(output.value).toBe("");
  expect(output.placeholder).toBe("16,384 (detected)");
  await input(editor.field("Context window"), "16384");
  expect(output.placeholder).toBe("4,096 (default)");
  await clickSave(editor);
  expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
    maxOutputTokens: null,
    contextWindowTokens: 16_384,
  });
});

it.each(["?route=x", "#route"] as const)(
  "does not normalize a trailing slash on a URL containing %s",
  async (suffix) => {
    const baseUrl = `https://model.invalid/v1${suffix}`;
    const editor = await renderModelEditor({
      ...automaticEntry,
      baseUrl,
      ...DETECTED_OUTPUT_LIMITS,
    });
    const output = editor.field("Max output");
    expect(output.placeholder).toBe("16,384 (detected)");
    await input(editor.field("Base URL"), `${baseUrl}/`);
    expect(output.placeholder).toBe("32,768 (default)");
  },
);

it.each(["abc", "0", "-1", "1.5", "1e3", "9007199254740992"])(
  "T10: keeps the last usable context for Max output while %s is typed",
  async (raw) => {
    const editor = await renderModelEditor({
      ...automaticEntry,
      detectedContextWindowTokens: 65_536,
      contextDiscovery: { status: "identified" },
    });
    await input(editor.field("Context window"), raw);
    expect(editor.field("Max output").placeholder).toBe("16,384 (default)");
  },
);

it("T10: an explicit Max output override is what gets saved", async () => {
  const editor = await renderModelEditor(automaticEntry);
  await input(editor.field("Context window"), "16384");
  await input(editor.field("Max output"), "8000");
  expect(editor.field("Max output").value).toBe("8000");
  await clickSave(editor);
  expect(editor.updateModel).toHaveBeenCalledWith(entry.id, {
    contextWindowTokens: 16384,
    maxOutputTokens: 8000,
  });
});

it.each(fields)(
  "associates the $label input with its visible label",
  async ({ label }) => {
    const editor = await renderModelEditor();
    const control = editor.field(label);
    expect(control.labels).toHaveLength(1);
    expect(control.labels?.[0].firstChild?.textContent).toBe(label);
    expect(control.getAttribute("aria-label")).toBeNull();
    expect(control.getAttribute("aria-labelledby")).toBeNull();
  },
);
