// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeLanguage, languageNames } from "../../i18n/index.js";
import { createMockRuntime } from "../../dev/mock-runtime.js";
import type { OhbabyWebRuntime } from "../../runtime/index.js";
import { selectSettings, settingsKey } from "../../store/settings-cache.js";
import { OhbabyWebApp } from "../App.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
// Any http(s) address passes the form check; the mock never calls it.
const BASE_URL = ["https:/", "model.invalid", "v1"].join("/");

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  initializeLanguage();
});

function mount(runtime: OhbabyWebRuntime): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<OhbabyWebApp runtime={runtime} />);
  });
  return container;
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
}

function dialog(): HTMLElement {
  const element = document.querySelector<HTMLElement>(".ohb-settings-dialog");
  if (!element) throw new Error("settings dialog not found");
  return element;
}

function dialogOpen(): boolean {
  const layer = document.querySelector<HTMLElement>(".ohb-settings-layer");
  return layer !== null && !layer.hidden;
}

/** A disclosure or editable row by its visible name. */
function row(name: string): HTMLButtonElement {
  const found = [
    ...dialog().querySelectorAll<HTMLButtonElement>(".ohb-settings-row-main"),
  ].find(
    (candidate) =>
      candidate.querySelector(".ohb-settings-row-title")?.textContent === name,
  );
  if (!found) throw new Error(`row not found: ${name}`);
  return found;
}

function button(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === name ||
      candidate.textContent.trim() === name,
  );
  if (!found) throw new Error(`button not found: ${name}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
}

function field(label: string): HTMLInputElement | HTMLSelectElement {
  const labelElement = [...dialog().querySelectorAll("label")].find(
    (candidate) => candidate.firstChild?.textContent === label,
  );
  const id = labelElement?.htmlFor;
  const control = id ? document.getElementById(id) : null;
  if (
    !(control instanceof HTMLInputElement) &&
    !(control instanceof HTMLSelectElement)
  )
    throw new Error(`field not found: ${label}`);
  return control;
}

async function type(
  control: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const prototype =
    control instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  await act(async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- React controlled inputs need the native setter in jsdom.
    const setValue = descriptor?.set;
    if (setValue) Reflect.apply(setValue, control, [value]);
    control.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}

async function key(target: Element, name: string): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true }),
    );
    await Promise.resolve();
  });
}

function archivedTitles(): string[] {
  return [
    ...dialog().querySelectorAll(".ohb-archived-list .ohb-settings-row-title"),
  ].map((title) => title.textContent);
}

function subagentSelect(label: string): HTMLSelectElement {
  const found = dialog().querySelector<HTMLSelectElement>(
    `select[aria-label='${label}']`,
  );
  if (!found) throw new Error(`select not found: ${label}`);
  return found;
}

function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("not found");
  return value;
}

function optionTexts(control: HTMLSelectElement): string[] {
  return [...control.options].map((option) => option.textContent);
}

async function change(
  control: HTMLSelectElement,
  value: string,
): Promise<void> {
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

async function openSettings(
  container: HTMLElement,
): Promise<HTMLButtonElement> {
  const gear = button(container, "Settings");
  await click(gear);
  await until(dialogOpen, "the settings dialog");
  return gear;
}

describe("settings dialog", () => {
  it("switches languages in place and keeps the preference local", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "General"));
    const selector = present(
      dialog().querySelector<HTMLSelectElement>("select"),
    );
    expect(selector.value).toBe("system");
    expect(optionTexts(selector)).toEqual([
      "System default",
      ...Object.values(languageNames),
    ]);
    selector.focus();
    for (const locale of Object.keys(languageNames)) {
      await change(selector, locale);
      expect(document.activeElement).toBe(selector);
      expect(document.documentElement.lang).toBe(locale);
      expect(localStorage.getItem("ohbaby.language")).toBe(locale);
      if (locale === "zh-Hans") {
        expect(dialog().querySelector(".ohb-field-label")?.textContent).toBe(
          "语言",
        );
        expect(
          dialog().querySelector(".ohb-settings-nav")?.textContent,
        ).toContain("模型");
        expect(
          dialog()
            .querySelector(".ohb-settings-close")
            ?.getAttribute("aria-label"),
        ).toBe("关闭设置");
      }
    }
    await change(selector, "system");
    expect(selector.value).toBe("system");
    expect(document.documentElement.lang).toBe("en");
  });

  it("opens from the gear, keeps the URL, closes on Escape and returns focus", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    const url = location.href;
    const gear = await openSettings(container);

    const nav = [
      ...dialog().querySelectorAll<HTMLButtonElement>(".ohb-settings-nav-item"),
    ].map((item) => item.textContent.trim());
    expect(nav).toEqual([
      "General",
      "Models",
      "Memory",
      "MCP",
      "Skills",
      "Web search",
      "Connections",
      "Archived",
      "About",
    ]);
    expect(
      dialog().querySelector("[aria-current='page']")?.textContent,
    ).toContain("Models");
    expect(document.activeElement?.textContent).toContain("Models");
    expect(document.querySelector(".ohb-shell")?.hasAttribute("inert")).toBe(
      true,
    );
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-flash"),
      "the model list",
    );
    expect(dialog().textContent).toContain("Default");
    expect(dialog().textContent).toContain("Needs setup");

    // A click on the scrim does not close it.
    const scrim = document.querySelector<HTMLElement>(".ohb-settings-scrim");
    if (scrim) await click(scrim);
    expect(dialogOpen()).toBe(true);

    await key(dialog(), "Escape");
    expect(dialogOpen()).toBe(false);
    expect(document.activeElement).toBe(gear);
    expect(location.href).toBe(url);
  });

  it("remembers an unsaved edit across close and drops it on a section switch", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await type(field("Label") as HTMLInputElement, "Draft label");
    await click(button(dialog(), "Close settings"));
    await openSettings(container);
    expect((field("Label") as HTMLInputElement).value).toBe("Draft label");

    await click(button(dialog(), "Web search"));
    await click(button(dialog(), "Models"));
    await until(
      () => dialog().textContent.includes("Add model"),
      "the model list",
    );
    expect(dialog().querySelector(".ohb-settings-editor")).toBeNull();
  });

  it.each(["ctrlKey", "metaKey"] as const)(
    "opens chat search with %s+K after settings closes",
    async (modifier) => {
      const runtime = createMockRuntime("settings");
      const container = mount(runtime);
      await openSettings(container);
      await click(button(dialog(), "Close settings"));
      await act(async () => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "k",
            bubbles: true,
            [modifier]: true,
          }),
        );
        await Promise.resolve();
      });
      const search = document.querySelector('[role="combobox"]');
      expect(search).not.toBeNull();
      expect(document.activeElement).toBe(search);
    },
  );

  it("keeps a model edit's original baseline when settings refresh", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await type(field("Label") as HTMLInputElement, "My edit");
    await act(async () => {
      await runtime.settings.updateModel("m3", {
        baseUrl: "https://changed-elsewhere.test/v1",
      });
    });
    update.mockClear();
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith("m3", { label: "My edit" });
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    const saved = selectSettings(
      runtime.settings.cache.getSnapshot(),
      "models",
    ).data?.models.find((model) => model.id === "m3");
    expect(saved?.baseUrl).toBe("https://changed-elsewhere.test/v1");
  });

  it("locks model edits and Back while saving, while settings can still close", async () => {
    const runtime = createMockRuntime("settings");
    const originalUpdate = runtime.settings.updateModel.bind(runtime.settings);
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(runtime.settings, "updateModel").mockImplementationOnce(
      async (id, patch) => {
        await pending;
        return originalUpdate(id, patch);
      },
    );
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await type(field("Label") as HTMLInputElement, "Saved label");
    await click(button(dialog(), "Save"));
    expect(field("Label").matches(":disabled")).toBe(true);
    expect(button(dialog(), "Replace").matches(":disabled")).toBe(true);
    expect(button(dialog(), "Back to Models").disabled).toBe(true);
    await click(button(dialog(), "Close settings"));
    expect(dialogOpen()).toBe(false);
    await act(async () => {
      release?.();
      await pending;
    });
    await openSettings(container);
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    expect(dialog().textContent).toContain("Saved label");
  });

  it("keeps a key reference added elsewhere while completing model setup", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-4.1"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-4.1"));
    await type(field("Base URL") as HTMLInputElement, "https://model.test/v1");
    await act(async () => {
      const protocol = field("Protocol") as HTMLSelectElement;
      protocol.value = "openai-compatible";
      protocol.dispatchEvent(new Event("change", { bubbles: true }));
      await runtime.settings.updateModel("m4", {
        apiKeyEnv: "ADDED_ELSEWHERE_KEY",
      });
    });
    expect(
      selectSettings(
        runtime.settings.cache.getSnapshot(),
        "models",
      ).data?.models.find((model) => model.id === "m4")?.configurationComplete,
    ).toBe(false);
    update.mockClear();
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith("m4", {
      baseUrl: "https://model.test/v1",
      interfaceProvider: "openai-compatible",
    });
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after completing setup",
    );
    expect(
      selectSettings(
        runtime.settings.cache.getSnapshot(),
        "models",
      ).data?.models.find((model) => model.id === "m4")?.apiKeyEnv,
    ).toBe("ADDED_ELSEWHERE_KEY");
  });

  it("sends only changed fields and clears a label with null", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-flash"),
      "the model list",
    );
    await click(button(dialog(), "Edit deepseek-v4.1-flash Work"));
    const save = button(dialog(), "Save");
    expect(save.disabled).toBe(true);
    await type(field("Label") as HTMLInputElement, "");
    await click(button(dialog(), "Replace"));
    await type(field("API key") as HTMLInputElement, "sk-test-secret");
    expect(save.disabled).toBe(false);
    await click(save);
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    expect(update).toHaveBeenCalledWith("m1", {
      label: null,
      apiKey: "sk-test-secret",
    });
    // Focus lands on the edited row, so Escape still closes the dialog.
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Edit deepseek-v4.1-flash",
    );
    await key(dialog(), "Escape");
    expect(dialogOpen()).toBe(false);
    expect(document.body.textContent).not.toContain("sk-test-secret");
  });

  it("blocks saving a cleared value that has no clear protocol", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "More options"));
    await type(field("Key variable") as HTMLInputElement, "");
    expect(button(dialog(), "Save").disabled).toBe(true);
    expect(dialog().textContent).toContain("This can't be cleared");
    await click(button(dialog(), "Restore"));
    expect((field("Key variable") as HTMLInputElement).value).toBe(
      "OPENAI_API_KEY",
    );
  });

  it("clears a token override with null, and a reopened editor stays empty", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "More options"));
    const max = field("Max output") as HTMLInputElement;
    expect(max.value).toBe("32000");
    // No context override: empty, and the placeholder is the detected value.
    expect((field("Context window") as HTMLInputElement).value).toBe("");
    expect((field("Context window") as HTMLInputElement).placeholder).toBe(
      "128,000 (detected)",
    );
    await type(field("Model") as HTMLInputElement, "different-model");
    expect((field("Context window") as HTMLInputElement).placeholder).toBe(
      "1,000,000 (default)",
    );
    await type(field("Model") as HTMLInputElement, "gpt-5.2");
    await type(max, "");
    expect(dialog().textContent).not.toContain("This can't be cleared");
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith("m3", { maxOutputTokens: null });
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "More options"));
    expect((field("Max output") as HTMLInputElement).value).toBe("");
    expect((field("Context window") as HTMLInputElement).value).toBe("");
    expect(button(dialog(), "Save").disabled).toBe(true);
  });

  it("shows context detection failures even when reasoning levels are known", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-pro"),
      "the model list",
    );
    await click(button(dialog(), "Edit deepseek-v4.1-pro"));
    const { data } = selectSettings(
      runtime.settings.cache.getSnapshot(),
      "models",
    );
    if (!data) throw new Error("Missing model settings");
    act(() => {
      runtime.settings.cache.update("models", {
        data: {
          ...data,
          models: data.models.map((model) =>
            model.id === "m2"
              ? {
                  ...model,
                  contextDiscovery: {
                    status: "identified",
                    reason: "rate-limit",
                  },
                }
              : model,
          ),
        },
      });
    });
    expect(field("Reasoning Effort")).toBeInstanceOf(HTMLSelectElement);
    expect(dialog().textContent).toContain(
      "Context window: Rate limited. Try again.",
    );
  });

  it("detects after saving a new model, without filling its token fields", async () => {
    const runtime = createMockRuntime("settings-empty");
    const create = vi.spyOn(runtime.settings, "createModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("No models yet."),
      "the empty list",
    );
    await click(button(dialog(), "Add model"));
    await type(field("Provider") as HTMLInputElement, "acme");
    await type(field("Model") as HTMLInputElement, "acme-1");
    await type(field("Base URL") as HTMLInputElement, BASE_URL);
    await click(button(dialog(), "Save"));
    expect(create).toHaveBeenCalledWith({
      provider: "acme",
      model: "acme-1",
      baseUrl: BASE_URL,
      interfaceProvider: "openai-compatible",
    });
    // The save returns before detection; its end arrives as a change event.
    await until(
      () => dialog().querySelector("[aria-label='Detecting']") !== null,
      "the detecting row",
    );
    await until(
      () => dialog().querySelector("[aria-label='Detecting']") === null,
      "detection to finish",
    );
    await click(button(dialog(), "Edit acme-1"));
    expect(field("Reasoning Effort")).toBeInstanceOf(HTMLSelectElement);
    await click(button(dialog(), "More options"));
    expect((field("Context window") as HTMLInputElement).value).toBe("");
    expect((field("Max output") as HTMLInputElement).value).toBe("");
    expect((field("Context window") as HTMLInputElement).placeholder).toBe(
      "128,000 (detected)",
    );
    expect((field("Max output") as HTMLInputElement).placeholder).toBe(
      "16,384 (detected)",
    );
  });

  it("T10: saves a small context window with a usable default output", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-flash"),
      "the model list",
    );
    await click(button(dialog(), "Edit deepseek-v4.1-flash Work"));
    await click(button(dialog(), "More options"));
    const context = field("Context window") as HTMLInputElement;
    const output = field("Max output") as HTMLInputElement;
    expect(output.value).toBe("");
    expect(output.placeholder).toBe("32,000 (default)");
    await type(context, "16384");
    // Before saving, the placeholder already shows what the entry will use.
    expect(output.placeholder).toBe("4,096 (default)");
    expect(dialog().textContent).not.toContain(
      "doesn't fit the context window",
    );
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith("m1", { contextWindowTokens: 16384 });
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    await click(button(dialog(), "Edit deepseek-v4.1-flash Work"));
    await click(button(dialog(), "More options"));
    expect((field("Context window") as HTMLInputElement).value).toBe("16384");
    expect((field("Max output") as HTMLInputElement).value).toBe("");
    expect((field("Max output") as HTMLInputElement).placeholder).toBe(
      "4,096 (default)",
    );
    expect(dialog().textContent).not.toContain(
      "doesn't fit the context window",
    );
  });

  it("keeps the draft and its baseline while detection updates the entry", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "More options"));
    await type(field("Context window") as HTMLInputElement, "64000");
    await type(field("Max output") as HTMLInputElement, "");
    await click(button(dialog(), "Detect again"));
    await until(
      () =>
        dialog().querySelector("[aria-label='Detecting Reasoning Effort']") ===
        null,
      "detection to finish",
    );
    expect(field("Reasoning Effort")).toBeInstanceOf(HTMLSelectElement);
    expect((field("Context window") as HTMLInputElement).value).toBe("64000");
    expect((field("Max output") as HTMLInputElement).value).toBe("");
    update.mockClear();
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith("m3", {
      contextWindowTokens: 64000,
      maxOutputTokens: null,
    });
  });

  it("shows the reread output limit after Detect again only for the saved route", async () => {
    const runtime = createMockRuntime("settings");
    const probe = vi.spyOn(runtime.settings, "probeModel");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "More options"));
    const output = field("Max output") as HTMLInputElement;
    await type(output, "");
    expect(output.placeholder).toBe("32,000 (default)");
    await click(button(dialog(), "Detect again"));
    await until(
      () => output.placeholder === "16,384 (detected)",
      "the detected output limit",
    );
    expect(probe).toHaveBeenCalledWith("m3");

    const baseUrl = field("Base URL") as HTMLInputElement;
    await type(baseUrl, `${baseUrl.value}/`);
    expect(output.placeholder).toBe("16,384 (detected)");
    await type(field("Model") as HTMLInputElement, "other-model");
    expect(output.placeholder).toBe("32,768 (default)");
    expect(update).not.toHaveBeenCalled();
  });

  it("shows the cleared Reasoning Effort notice and a repairable token budget", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("claude-haiku-5-5"),
      "the model list",
    );
    await click(button(dialog(), "Edit claude-haiku-5-5"));
    expect(dialog().textContent).toContain(
      "Unsupported minimal effort was cleared",
    );
    await click(button(dialog(), "Back to Models"));
    await act(async () => {
      await runtime.settings.updateModel("m3", { contextWindowTokens: 16_384 });
    });
    await until(
      () => dialog().textContent.includes("Check settings"),
      "the row warning",
    );
    // The entry still opens and can be repaired.
    await click(button(dialog(), "Edit gpt-5.2"));
    expect(dialog().textContent).toContain("doesn't fit the context window");
    await type(field("Max output") as HTMLInputElement, "8000");
    await click(button(dialog(), "Save"));
    await until(
      () => dialog().querySelector(".ohb-settings-editor") === null,
      "the list after saving",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    expect(dialog().textContent).not.toContain(
      "doesn't fit the context window",
    );
  });

  it("asks before every model delete and says what happens to its chats", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-pro"),
      "the model list",
    );
    expect(dialog().textContent).toContain(
      "Default is used by new chats and chats that haven't picked a model.",
    );
    await click(button(dialog(), "deepseek-v4.1-pro actions"));
    await click(button(document.body, "Delete"));
    const first = document.querySelector<HTMLElement>(".ohb-confirm-dialog");
    expect(first?.textContent).toContain(
      "Chats using this model will switch to the default model.",
    );
    expect(first?.textContent).not.toContain("becomes the default");
    await click(button(first ?? document.body, "Delete"));
    await until(
      () => !dialog().textContent.includes("deepseek-v4.1-pro"),
      "the deleted row",
    );

    await click(button(dialog(), "deepseek-v4.1-flash actions"));
    await click(button(document.body, "Delete"));
    const confirm = document.querySelector<HTMLElement>(".ohb-confirm-dialog");
    expect(confirm?.textContent).toContain("Delete deepseek-v4.1-flash?");
    expect(confirm?.textContent).toContain(
      "The next available model becomes the default.",
    );
    expect(document.activeElement?.textContent).toBe("Cancel");
    // Escape closes the confirmation only.
    if (confirm) await key(confirm, "Escape");
    expect(document.querySelector(".ohb-confirm-dialog")).toBeNull();
    expect(dialogOpen()).toBe(true);
  });

  it("sets the subagent model and its level, then follows the chat again", async () => {
    const runtime = createMockRuntime("settings");
    const select = vi.spyOn(runtime.settings, "selectSubagentModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () =>
        dialog().querySelector("select[aria-label='Subagent model']") !== null,
      "the subagent row",
    );
    const model = subagentSelect("Subagent model");
    expect(model.value).toBe("");
    expect(optionTexts(model)).toContain("Follow chat");
    // Only complete entries can be picked.
    expect(optionTexts(model)).not.toContain("gpt-4.1");
    expect(
      dialog().querySelector("select[aria-label='Subagent Reasoning Effort']"),
    ).toBeNull();

    await change(model, "m2");
    expect(select).toHaveBeenLastCalledWith({ id: "m2" });
    await until(
      () =>
        dialog().querySelector(
          "select[aria-label='Subagent Reasoning Effort']",
        ) !== null && !subagentSelect("Subagent model").disabled,
      "the subagent levels",
    );
    const level = subagentSelect("Subagent Reasoning Effort");
    expect(level.value).toBe("");
    expect(optionTexts(level)[0]).toBe("Model default (high)");

    await change(level, "low");
    expect(select).toHaveBeenLastCalledWith({
      id: "m2",
      reasoning: { enabled: true, effort: "low" },
    });
    await until(
      () =>
        subagentSelect("Subagent Reasoning Effort").value === "low" &&
        !subagentSelect("Subagent Reasoning Effort").disabled,
      "the saved level",
    );

    await change(subagentSelect("Subagent model"), "");
    expect(select).toHaveBeenLastCalledWith({ id: null });
    await until(
      () =>
        dialog().querySelector(
          "select[aria-label='Subagent Reasoning Effort']",
        ) === null && !subagentSelect("Subagent model").disabled,
      "Follow chat",
    );
  });

  it("saves the subagent's Thinking switch and effort, and returns to the model default", async () => {
    const runtime = createMockRuntime("settings-thinking");
    const select = vi.spyOn(runtime.settings, "selectSubagentModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () =>
        dialog().querySelector("select[aria-label='Subagent model']") !== null,
      "the subagent row",
    );
    const thinking = (): HTMLButtonElement | null =>
      dialog().querySelector<HTMLButtonElement>(
        "[role='switch'][aria-label='Subagent Thinking']",
      );
    const effort = (): HTMLSelectElement | null =>
      dialog().querySelector<HTMLSelectElement>(
        "select[aria-label='Subagent Reasoning Effort']",
      );
    const idle = (): boolean => !subagentSelect("Subagent model").disabled;
    const useDefault = (): HTMLButtonElement | undefined =>
      [...dialog().querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Use model default",
      );

    await change(subagentSelect("Subagent model"), "t1");
    expect(select).toHaveBeenLastCalledWith({ id: "t1" });
    await until(() => effort() !== null && idle(), "the subagent Thinking");
    expect(thinking()?.getAttribute("aria-checked")).toBe("true");
    expect(effort()?.value).toBe("");
    expect(optionTexts(present(effort()))).toEqual([
      "Model default (xhigh)",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    // T3: Off keeps the shown effort, so the request matches the page.
    await click(present(thinking()));
    expect(select).toHaveBeenLastCalledWith({
      id: "t1",
      reasoning: { enabled: false, effort: "xhigh" },
    });
    await until(
      () => effort() === null && useDefault() !== undefined && idle(),
      "Thinking off",
    );
    expect(thinking()?.getAttribute("aria-checked")).toBe("false");

    // D7: back to following the entry.
    await click(present(useDefault()));
    expect(select).toHaveBeenLastCalledWith({ id: "t1" });
    await until(
      () => effort()?.value === "" && useDefault() === undefined && idle(),
      "the model default",
    );
    expect(thinking()?.getAttribute("aria-checked")).toBe("true");

    // T6
    await change(present(effort()), "low");
    expect(select).toHaveBeenLastCalledWith({
      id: "t1",
      reasoning: { enabled: true, effort: "low" },
    });
    await until(() => effort()?.value === "low" && idle(), "the saved effort");

    // T9 and T7: a binary model follows its entry and saves no effort.
    await change(subagentSelect("Subagent model"), "t3");
    expect(select).toHaveBeenLastCalledWith({ id: "t3" });
    await until(
      () => effort() === null && thinking() !== null && idle(),
      "the binary model",
    );
    await click(present(thinking()));
    expect(select).toHaveBeenLastCalledWith({
      id: "t3",
      reasoning: { enabled: false },
    });
    await until(
      () => thinking()?.getAttribute("aria-checked") === "false" && idle(),
      "binary Thinking off",
    );
    expect(dialog().querySelector("[role='alert']")).toBeNull();
  });

  it("says subagents follow the chat when their model or provider is deleted", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("deepseek-v4.1-pro"),
      "the model list",
    );
    await act(async () => {
      await runtime.settings.selectSubagentModel({ id: "m3" });
    });
    await until(
      () => subagentSelect("Subagent model").value === "m3",
      "the subagent model",
    );
    await click(button(dialog(), "gpt-5.2 actions"));
    await click(button(document.body, "Delete"));
    const single = document.querySelector<HTMLElement>(".ohb-confirm-dialog");
    expect(single?.textContent).toContain(
      "Subagents will follow the chat's model.",
    );
    await click(button(single ?? document.body, "Delete"));
    await until(
      () => subagentSelect("Subagent model").value === "",
      "Follow chat after the delete",
    );

    await act(async () => {
      await runtime.settings.selectSubagentModel({ id: "m1" });
    });
    await until(
      () => subagentSelect("Subagent model").value === "m1",
      "the subagent model",
    );
    await click(button(dialog(), "deepseek actions"));
    await click(button(document.body, "Delete provider"));
    const provider = document.querySelector<HTMLElement>(".ohb-confirm-dialog");
    expect(provider?.textContent).toContain(
      "Subagents will follow the chat's model.",
    );
    if (provider) await key(provider, "Escape");

    // Another model's delete says nothing about subagents.
    await click(button(dialog(), "claude-sonnet-5-5 actions"));
    await click(button(document.body, "Delete"));
    expect(
      document.querySelector(".ohb-confirm-dialog")?.textContent,
    ).not.toContain("Subagents");
  });

  it("shows a model's Reasoning Effort, detects it again and saves its default level", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const probe = vi.spyOn(runtime.settings, "probeModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    expect(dialog().textContent).toContain("Detection failed. Try again.");
    await click(button(dialog(), "Detect again"));
    await until(
      () => dialog().querySelector("select option[value='high']") !== null,
      "the detected levels",
    );
    expect(probe).toHaveBeenCalledWith("m3");
    const level = field("Reasoning Effort");
    expect(level.value).toBe("");
    expect(level.textContent).toContain("Model default (medium)");
    await act(async () => {
      level.value = "high";
      level.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await click(button(dialog(), "Save"));
    await until(() => update.mock.calls.length > 0, "the save");
    expect(update).toHaveBeenCalledWith("m3", {
      reasoning: { enabled: true, effort: "high" },
    });
  });

  it("lets Detect again restart detection and settles only on the latest press", async () => {
    const runtime = createMockRuntime("settings");
    const original = runtime.settings.probeModel.bind(runtime.settings);
    let failFirst: ((error: Error) => void) | undefined;
    vi.spyOn(runtime.settings, "probeModel")
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            failFirst = reject;
          }),
      )
      .mockImplementationOnce((id) => original(id));
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("gpt-5.2"),
      "the model list",
    );
    await click(button(dialog(), "Edit gpt-5.2"));
    await click(button(dialog(), "Detect again"));
    // Still pressable: the server cancels the older task.
    expect(button(dialog(), "Detect again").disabled).toBe(false);
    await click(button(dialog(), "Detect again"));
    await until(
      () => dialog().querySelector("select option[value='high']") !== null,
      "the detected levels",
    );
    await act(async () => {
      failFirst?.(new Error("cancelled"));
      await Promise.resolve();
    });
    expect(dialog().textContent).not.toContain("cancelled");
    expect(
      dialog().querySelector("[aria-label='Detecting Reasoning Effort']"),
    ).toBeNull();
  });

  it("finishes a keyless Needs setup entry on Save and makes it the default", async () => {
    const runtime = createMockRuntime("settings-legacy");
    const update = vi.spyOn(runtime.settings, "updateModel");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => dialog().textContent.includes("Needs setup"),
      "the legacy entry",
    );
    await click(button(dialog(), "Edit anthropic/claude-sonnet-5"));
    expect(dialog().textContent).toContain("Not set");
    const save = button(dialog(), "Save");
    expect(save.disabled).toBe(false);
    await click(save);
    await until(
      () => dialog().textContent.includes("Default"),
      "the completed default",
    );
    // No key typed: Save confirms no-key mode instead of sending nothing.
    expect(update).toHaveBeenCalledWith("legacy", { apiKeyEnv: null });
    expect(dialog().textContent).not.toContain("Needs setup");
  });

  it("puts a server field error under its input and keeps the input", async () => {
    const runtime = createMockRuntime("settings-errors");
    const container = mount(runtime);
    await openSettings(container);
    await until(
      () => !button(dialog(), "Add model").disabled,
      "the model list",
    );
    await click(button(dialog(), "Add model"));
    await type(field("Provider") as HTMLInputElement, "acme");
    await type(field("Model") as HTMLInputElement, "acme-1");
    await type(field("Base URL") as HTMLInputElement, "https://acme.test/v1");
    await click(button(dialog(), "Save"));
    await until(
      () => dialog().textContent.includes("Has an invalid format"),
      "the field error",
    );
    const model = field("Model");
    expect(model.value).toBe("acme-1");
    expect(model.getAttribute("aria-invalid")).toBe("true");
  });

  it("returns to the draft once a model added from a send becomes the default", async () => {
    const runtime = createMockRuntime("settings-empty");
    const container = mount(runtime);
    const composer = container.querySelector("textarea");
    if (!composer) throw new Error("composer not found");
    await type(composer, "hello there");
    await click(button(container, "Send message"));
    await until(dialogOpen, "the dialog opened by sending");
    expect(
      dialog().querySelector("[aria-current='page']")?.textContent,
    ).toContain("Models");
    await until(
      () => dialog().textContent.includes("No models yet."),
      "the empty list",
    );
    await click(button(dialog(), "Add model"));
    await type(field("Provider") as HTMLInputElement, "acme");
    await type(field("Model") as HTMLInputElement, "acme-1");
    await type(field("Base URL") as HTMLInputElement, "https://acme.test/v1");
    await click(button(dialog(), "Save"));
    await until(() => !dialogOpen(), "the dialog to close");
    expect(
      selectSettings(runtime.settings.cache.getSnapshot(), "models").data
        ?.active?.provider,
    ).toBe("acme");
    expect(container.querySelector("textarea")?.value).toBe("hello there");
  });

  it("saves a Web search key without echoing it", async () => {
    const runtime = createMockRuntime("settings-empty");
    const update = vi.spyOn(runtime.settings, "updateSearch");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Web search"));
    await until(
      () => dialog().textContent.includes("Not set"),
      "the search form",
    );
    await click(button(dialog(), "Add key"));
    await type(field("API key") as HTMLInputElement, "tvly-secret");
    await click(button(dialog(), "Save"));
    await until(
      () => dialog().textContent.includes("Configured"),
      "the saved key",
    );
    expect(update).toHaveBeenCalledWith({ apiKey: "tvly-secret" });
    expect(document.body.textContent).not.toContain("tvly-secret");
    expect(button(dialog(), "Save").disabled).toBe(true);
  });

  it("names Tavily with a key link and shows search defaults up front", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Web search"));
    await until(
      () => dialog().textContent.includes("Configured"),
      "the search form",
    );
    const link = dialog().querySelector<HTMLAnchorElement>(
      "a.ohb-settings-link",
    );
    expect(link?.textContent).toBe("Get an API key");
    expect(link?.href).toBe("https://app.tavily.com/");
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toBe("noopener noreferrer");
    expect(dialog().textContent).toContain("Built-in search by Tavily");
    for (const label of ["Search depth", "Max results", "Topic"])
      expect(field(label)).toBeTruthy();
    expect(button(dialog(), "More options").getAttribute("aria-expanded")).toBe(
      "false",
    );
  });

  it("keeps a search edit's original baseline when settings refresh", async () => {
    const runtime = createMockRuntime("settings");
    const update = vi.spyOn(runtime.settings, "updateSearch");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Web search"));
    await until(
      () => dialog().textContent.includes("Configured"),
      "the search form",
    );
    await click(button(dialog(), "More options"));
    await type(field("Timeout") as HTMLInputElement, "120");
    await act(async () => {
      await runtime.settings.updateSearch({
        baseUrl: "https://changed-elsewhere.test/search",
      });
    });
    update.mockClear();
    await click(button(dialog(), "Save"));
    expect(update).toHaveBeenCalledWith({ defaults: { timeout: 120 } });
    await until(
      () => !field("Timeout").matches(":disabled"),
      "the saved search form",
    );
    expect(field("Base URL").value).toBe(
      "https://changed-elsewhere.test/search",
    );
  });

  it("locks search edits while saving and unlocks them after the response", async () => {
    const runtime = createMockRuntime("settings");
    const originalUpdate = runtime.settings.updateSearch.bind(runtime.settings);
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(runtime.settings, "updateSearch").mockImplementationOnce(
      async (patch) => {
        await pending;
        return originalUpdate(patch);
      },
    );
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Web search"));
    await until(
      () => dialog().textContent.includes("Configured"),
      "the search form",
    );
    await click(button(dialog(), "More options"));
    await type(field("Timeout") as HTMLInputElement, "120");
    await click(button(dialog(), "Save"));
    expect(field("Timeout").matches(":disabled")).toBe(true);
    expect(button(dialog(), "Replace").matches(":disabled")).toBe(true);
    await act(async () => {
      release?.();
      await pending;
    });
    await until(() => !field("Timeout").matches(":disabled"), "the saved form");
    expect(field("Timeout").value).toBe("120");
    expect(button(dialog(), "Save").disabled).toBe(true);
  });

  describe("Memory", () => {
    function recallSwitch(): HTMLButtonElement {
      const element = dialog().querySelector<HTMLButtonElement>(
        'button[role="switch"]',
      );
      if (!element) throw new Error("session recall switch not found");
      return element;
    }

    async function openMemory(scenario: string): Promise<OhbabyWebRuntime> {
      const runtime = createMockRuntime(scenario);
      const container = mount(runtime);
      await openSettings(container);
      await click(button(dialog(), "Memory"));
      return runtime;
    }

    it("reads the switch and labels it from its row", async () => {
      const runtime = await openMemory("settings");
      await until(
        () => dialog().querySelector('button[role="switch"]') !== null,
        "the session recall switch",
      );
      const control = recallSwitch();
      expect(control.type).toBe("button");
      expect(control.getAttribute("aria-checked")).toBe(
        String(
          selectSettings(runtime.settings.cache.getSnapshot(), "history").data
            ?.enabled,
        ),
      );
      expect(control.getAttribute("aria-checked")).toBe("false");
      const label = document.getElementById(
        control.getAttribute("aria-labelledby") ?? "",
      );
      expect(label?.textContent).toBe("Session recall");
      const description = document.getElementById(
        control.getAttribute("aria-describedby") ?? "",
      );
      expect(description?.textContent).toBe(
        "After a session has been compacted twice, the agent can look back at its earlier work. Takes effect the next time the agent starts working.",
      );
      expect(control.textContent).toBe("");
    });

    it("shows a failed read with Retry like other sections", async () => {
      await openMemory("settings-errors");
      await until(
        () => dialog().querySelector(".ohb-settings-status.is-error") !== null,
        "the read failure",
      );
      expect(dialog().querySelector('button[role="switch"]')).toBeNull();
      await click(button(dialog(), "Retry"));
      await until(
        () => dialog().querySelector('button[role="switch"]') !== null,
        "the switch after Retry",
      );
      expect(recallSwitch().getAttribute("aria-checked")).toBe("false");
    });

    it("saves on click, holds the switch while saving, and keeps it on", async () => {
      const runtime = await openMemory("settings");
      await until(
        () => dialog().querySelector('button[role="switch"]') !== null,
        "the session recall switch",
      );
      const original = runtime.settings.updateHistory.bind(runtime.settings);
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const update = vi
        .spyOn(runtime.settings, "updateHistory")
        .mockImplementation(async (patch) => {
          await gate;
          return original(patch);
        });
      await click(recallSwitch());
      expect(update).toHaveBeenCalledWith({ enabled: true });
      expect(recallSwitch().getAttribute("aria-checked")).toBe("true");
      expect(recallSwitch().getAttribute("aria-disabled")).toBe("true");
      // A second click while saving sends nothing.
      await click(recallSwitch());
      expect(update).toHaveBeenCalledTimes(1);
      await act(async () => {
        release?.();
        await gate;
      });
      await until(
        () => !recallSwitch().hasAttribute("aria-disabled"),
        "the saved switch",
      );
      expect(recallSwitch().getAttribute("aria-checked")).toBe("true");
      expect(
        selectSettings(runtime.settings.cache.getSnapshot(), "history").data,
      ).toEqual({ enabled: true });
      expect(dialog().querySelector(".ohb-memory-text .ohb-field-error")).toBe(
        null,
      );
    });

    it("springs back and says why when a save fails", async () => {
      await openMemory("settings-errors");
      await until(
        () => dialog().querySelector(".ohb-settings-status.is-error") !== null,
        "the read failure",
      );
      await click(button(dialog(), "Retry"));
      await until(
        () => dialog().querySelector('button[role="switch"]') !== null,
        "the switch after Retry",
      );
      await click(recallSwitch());
      await until(
        () =>
          dialog().querySelector(".ohb-memory-text .ohb-field-error") !== null,
        "the save error",
      );
      const control = recallSwitch();
      expect(control.getAttribute("aria-checked")).toBe("false");
      expect(control.hasAttribute("aria-disabled")).toBe(false);
      const error = dialog().querySelector(".ohb-memory-text .ohb-field-error");
      expect(error?.textContent).toBe("Could not save the setting");
      expect(control.getAttribute("aria-describedby")).toContain(
        error?.id ?? "missing",
      );
    });
  });

  it("shows MCP config with the actual status and never writes", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    const reads = vi.spyOn(runtime.settings, "load");
    await openSettings(container);
    await click(button(dialog(), "MCP"));
    await until(
      () => dialog().textContent.includes("3 tools"),
      "the MCP status",
    );
    const rows = [...dialog().querySelectorAll(".ohb-settings-row")].map(
      (row) => row.textContent,
    );
    expect(rows).toEqual([
      "github3 tools",
      "filesystemFailed",
      "docs-searchOff",
    ]);
    await click(row("filesystem"));
    expect(dialog().textContent).toContain("spawn mcp-filesystem ENOENT");
    await click(row("docs-search"));
    // Header and env values never reach the page, only their names.
    expect(dialog().textContent).toContain("Authorization");
    // No inputs, switches or write buttons in the section.
    expect(
      dialog().querySelectorAll(".ohb-settings-content input"),
    ).toHaveLength(0);
    expect(dialog().textContent).not.toMatch(
      /Save|Delete|Reconnect|Add server/u,
    );
    reads.mockClear();
    await click(button(dialog(), "Refresh"));
    expect(reads.mock.calls.map(([kind]) => kind).sort()).toEqual([
      "mcpServers",
      "mcpStatus",
    ]);
  });

  it("shows migration status for old MCP transports omitted from the saved config list", async () => {
    const runtime = createMockRuntime("settings");
    const load = runtime.settings.load.bind(runtime.settings);
    const migration = "Use the server's Streamable HTTP endpoint.";
    vi.spyOn(runtime.settings, "load").mockImplementation((kind, options) => {
      if (kind !== "mcpServers" && kind !== "mcpStatus")
        return load(kind, options);

      runtime.settings.cache.update(
        settingsKey(kind, runtime.settings.directory ?? ""),
        {
          status: "ready",
          data:
            kind === "mcpServers"
              ? []
              : [
                  {
                    name: "old-global",
                    origin: "global",
                    enabled: true,
                    status: "failed",
                    unsupportedTransport: true,
                    error: migration,
                    toolCount: 0,
                    tools: [],
                  },
                  {
                    name: "old-project",
                    origin: "project",
                    enabled: false,
                    status: "disabled",
                    unsupportedTransport: true,
                    toolCount: 0,
                    tools: [],
                  },
                  {
                    name: "ordinary-project",
                    origin: "project",
                    enabled: true,
                    status: "connected",
                    toolCount: 0,
                    tools: [],
                  },
                ],
        },
      );
      return Promise.resolve();
    });
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "MCP"));
    await until(
      () => dialog().textContent.includes("old-global"),
      "the legacy MCP status",
    );
    expect(dialog().textContent).toContain("old-globalFailed");
    expect(dialog().textContent).toContain("old-projectOff");
    expect(dialog().textContent).not.toContain("ordinary-project");
    expect(dialog().textContent).not.toContain("No MCP servers.");
    await click(row("old-global"));
    expect(dialog().textContent).toContain("Legacy SSE");
    expect(dialog().textContent).toContain(migration);
    await click(row("old-global"));
    await click(row("old-project"));
    expect(dialog().textContent).not.toContain(migration);
  });

  it("keeps the MCP config when the status read fails", async () => {
    const runtime = createMockRuntime("settings-errors");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "MCP"));
    await until(
      () =>
        dialog().textContent.includes("Couldn't read the connection status."),
      "the status failure",
    );
    expect(dialog().textContent).toContain("github—");
    expect(button(dialog(), "Retry")).toBeDefined();
  });

  it("lists only global skills and leaves out absent About items", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Skills"));
    await until(() => dialog().textContent.includes("humanizer"), "skills");
    expect(dialog().textContent).not.toContain("project-only");
    await click(row("humanizer"));
    expect(dialog().textContent).toContain(
      "/Users/demo/.ohbaby/skills/humanizer/SKILL.md",
    );
    await click(button(dialog(), "About"));
    await until(() => dialog().textContent.includes("0.1.16"), "About");
    expect(dialog().textContent).toContain("Diagnostics file");
  });

  it("restores an archived chat to Recents and deletes another after confirming", async () => {
    const runtime = createMockRuntime("archived");
    const container = mount(runtime);
    await openSettings(container);
    await click(button(dialog(), "Archived"));
    const onboarding = "Sketch the old prototype's onboarding";
    await until(() => dialog().textContent.includes(onboarding), "archived");
    expect(dialog().textContent).toContain("old-prototype · Archived");
    await click(button(dialog(), `Restore “${onboarding}”`));
    await until(
      () => !archivedTitles().includes(onboarding),
      "the restored row to leave",
    );
    // Its workspace folder is gone, so it comes back without one (D4).
    expect(
      runtime.catalog
        .getSnapshot()
        .sessions.find((session) => session.title === onboarding),
    ).toMatchObject({ status: "active", workspaceDirectory: null });

    const reading = "Reading list for the week";
    await click(button(dialog(), `Delete “${reading}”`));
    await click(button(document.body, "Delete"));
    await until(
      () => !archivedTitles().includes(reading),
      "the deleted row to leave",
    );
    expect(
      runtime.catalog
        .getSnapshot()
        .sessions.some((session) => session.title === reading),
    ).toBe(false);
  });
});

describe("composer controls", () => {
  it("chooses a draft's model without touching the default", async () => {
    const runtime = createMockRuntime("settings");
    const select = vi.spyOn(runtime.settings, "selectModel");
    const container = mount(runtime);
    const trigger = (): HTMLButtonElement => {
      const element =
        container.querySelector<HTMLButtonElement>(".ohb-model-button");
      if (!element) throw new Error("model button not found");
      return element;
    };
    // The name alone; the dim effort after it is checked in ModelMenu tests.
    const modelName = (): string | undefined =>
      trigger().querySelector("span")?.textContent;
    // The connected model shows first; wait for the list behind the menu.
    await until(
      () =>
        modelName() === "deepseek-v4.1-flash" &&
        selectSettings(runtime.settings.cache.getSnapshot(), "models").data !==
          undefined,
      "the label and the list",
    );
    await click(trigger());
    const menu = document.querySelector<HTMLElement>(".ohb-model-menu");
    if (!menu) throw new Error("model menu not found");
    const items = [...menu.querySelectorAll("[role='menuitem']")].map(
      (item) => item.textContent,
    );
    // Only complete models, the default tagged quietly, Manage models… last.
    expect(items).not.toContain("gpt-4.1");
    expect(items).toContain("deepseek-v4.1-flash · Workdefault");
    expect(items.at(-1)).toBe("Manage models…");
    await click(button(menu, "claude-sonnet-5-5 · Personal"));
    await until(
      () => modelName() === "claude-sonnet-5-5" && !trigger().disabled,
      "the draft's model",
    );
    expect(select).not.toHaveBeenCalled();
    expect(container.textContent).not.toMatch(/next turn|default model/iu);

    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(menu.querySelector('[aria-current="true"]')?.textContent).toContain(
      "claude-sonnet-5-5",
    );
    await click(button(menu, "Effort, medium"));
    await click(button(document.body, "high"));
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    // The first prompt carries the pick, so the new chat keeps it (T20).
    const submit = vi.spyOn(runtime, "submitPrompt");
    const composer = container.querySelector("textarea");
    if (!composer) throw new Error("composer not found");
    await type(composer, "hello");
    await click(button(container, "Send message"));
    await until(() => submit.mock.calls.length === 1, "the first prompt");
    expect(submit.mock.calls[0]?.[1]).toMatchObject({
      modelEntryId: "m5",
      reasoning: { effort: "high" },
    });

    // A pick deleted meanwhile falls back to the default and is not sent.
    await act(async () => {
      await runtime.settings.deleteModel("m5");
    });
    await until(
      () => modelName() === "deepseek-v4.1-flash",
      "the default again",
    );
    await type(composer, "again");
    await click(button(container, "Send message"));
    await until(() => submit.mock.calls.length === 2, "the second prompt");
    expect(submit.mock.calls[1]?.[1]).not.toHaveProperty("modelEntryId");
  });

  it("opens the permission card from More and returns focus to More after cancellation", async () => {
    const runtime = createMockRuntime("settings");
    const container = mount(runtime);
    const more = button(container, "More controls");
    await click(more);
    const menu = document.querySelector<HTMLElement>(".ohb-menu");
    if (!menu) throw new Error("More menu not found");
    // Reasoning Effort moved to the model menu (D37).
    expect(menu.textContent).not.toContain("Reasoning Effort");
    expect(
      [...menu.querySelectorAll(".ohb-permission-menu-label")].map(
        (row) => row.textContent,
      ),
    ).toEqual(["Ask for approval", "Auto-review", "Full access"]);
    const fullAccess =
      menu.querySelector<HTMLButtonElement>("button.is-danger");
    if (!fullAccess) throw new Error("Full access option missing");
    await click(fullAccess);
    expect(document.body.textContent).toContain("Enable full access?");
    await click(button(document.body, "Not now"));
    await until(() => document.activeElement === more, "focus back on More");
  });

  it("opens the Effort levels from the model menu and closes after a choice", async () => {
    const base = createMockRuntime("running");
    const mock = base.client;
    if (!mock) throw new Error("mock client missing");
    const updates: unknown[] = [];
    const client = new Proxy(mock, {
      get(target, key, receiver): unknown {
        if (key === "getCurrentModel")
          return () =>
            Promise.resolve({
              provider: "p",
              model: "m",
              baseUrl: "https://p.test",
              interfaceProvider: "openai-compatible",
              reasoning: {
                status: "identified",
                mode: "effort",
                supportsDisabled: true,
                efforts: ["low", "high"],
                default: { enabled: true, effort: "low" },
              },
            });
        if (key === "updateSessionReasoning")
          return (input: { reasoning: unknown }) => {
            updates.push(input.reasoning);
            return new Promise(() => undefined);
          };
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const runtime: OhbabyWebRuntime = { ...base, client };
    const container = mount(runtime);
    const trigger = (): HTMLButtonElement => {
      const element =
        container.querySelector<HTMLButtonElement>(".ohb-model-button");
      if (!element) throw new Error("model button not found");
      return element;
    };
    await until(
      () =>
        trigger().querySelector(".ohb-model-button-effort")?.textContent ===
        "low",
      "the reasoning capability",
    );
    await click(trigger());
    const menu = (): HTMLElement => {
      const element = document.querySelector<HTMLElement>(".ohb-menu");
      if (!element) throw new Error("menu not found");
      return element;
    };
    await click(button(menu(), "Effort, low"));
    expect(button(menu(), "Effort").className).toContain("ohb-menu-back");
    // Esc goes back to the first level instead of closing.
    await key(menu(), "Escape");
    await click(button(menu(), "Effort, low"));
    await click(button(menu(), "high"));
    expect(updates).toEqual([{ effort: "high" }]);
    // A choice closes the menu and returns focus to the model button.
    expect(document.querySelector(".ohb-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
