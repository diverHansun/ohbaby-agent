// @vitest-environment jsdom
import type { UiSettingsModel, UiSettingsModels } from "ohbaby-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { SettingsApi } from "../../api/daemon/settings-client.js";
import { SettingsLayer } from "../../runtime/settings-layer.js";
import { ModelsSection } from "./ModelsSection.js";

/**
 * improve-1 T15/T15b/T14b: a silent metadata refresh reaches the page only
 * as `settings.changed`/`model.invalidated` followed by a reread of
 * `GET /v1/settings/models`. These tests drive that path through the real
 * SettingsLayer and show the server's new projection.
 */

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

const WIDE = {
  detectedContextWindowTokens: 1_048_576,
  detectedMaxOutputTokens: 32_768,
  effectiveContextWindowTokens: 1_048_576,
  effectiveMaxOutputTokens: 32_768,
} as const;
const NARROW = {
  detectedContextWindowTokens: 65_536,
  detectedMaxOutputTokens: 8_192,
  effectiveContextWindowTokens: 65_536,
  effectiveMaxOutputTokens: 8_192,
} as const;

function model(extra: Partial<UiSettingsModel> = {}): UiSettingsModel {
  return {
    id: "local",
    provider: "omlx",
    model: "local-model",
    baseUrl: "http://127.0.0.1:8000/v1",
    interfaceProvider: "openai-compatible",
    apiKeyConfigured: false,
    configurationComplete: true,
    ...WIDE,
    contextDiscovery: { status: "identified" },
    reasoning: { status: "identified", mode: "none", efforts: [] },
    ...extra,
  };
}

function listOf(entry: UiSettingsModel): UiSettingsModels {
  return {
    active: { id: entry.id, provider: entry.provider, model: entry.model },
    subagent: null,
    models: [entry],
  };
}

interface FakeServer {
  readonly settings: SettingsLayer;
  readonly getModels: Mock<SettingsApi["getModels"]>;
  readonly updateModel: Mock<SettingsApi["updateModel"]>;
  /** What the next `GET /v1/settings/models` returns. */
  next: UiSettingsModel;
  /** Holds GETs until the returned release is called. */
  hold(): () => void;
}

/** The daemon's models route behind a real SettingsLayer. */
function fakeServer(initial: UiSettingsModel): FakeServer {
  let next = initial;
  let gate: Promise<void> | undefined;
  const getModels = vi.fn<SettingsApi["getModels"]>(async () => {
    const answer = listOf(next);
    await gate;
    return answer;
  });
  const updateModel = vi.fn<SettingsApi["updateModel"]>(() =>
    Promise.resolve(listOf(next)),
  );
  const api: Partial<SettingsApi> = { getModels, updateModel };
  return {
    settings: new SettingsLayer(api as SettingsApi, () => "/workspace"),
    getModels,
    updateModel,
    get next(): UiSettingsModel {
      return next;
    },
    set next(value) {
      next = value;
    },
    hold(): () => void {
      let release!: () => void;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
  };
}

function mount(element: React.ReactElement): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(element);
  });
  return container;
}

async function until(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`timed out waiting for ${label}`);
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

function field(scope: ParentNode, label: string): HTMLInputElement {
  const found = [...scope.querySelectorAll("label")].find(
    (candidate) => candidate.firstChild?.textContent === label,
  );
  const control = found ? document.getElementById(found.htmlFor) : null;
  if (!(control instanceof HTMLInputElement))
    throw new Error(`field not found: ${label}`);
  return control;
}

async function type(control: HTMLInputElement, value: string): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  );
  await act(async () => {
    control.focus();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- React controlled inputs need the native setter in jsdom.
    const setValue = descriptor?.set;
    if (setValue) Reflect.apply(setValue, control, [value]);
    control.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}

/** What the runtime does with a `settings.changed` for the model domain. */
async function serverChanged(settings: SettingsLayer): Promise<void> {
  await act(async () => {
    settings.invalidate(["model"]);
    await Promise.resolve();
  });
}

async function openEditor(container: HTMLElement): Promise<HTMLElement> {
  await until(
    () => container.textContent.includes("local-model"),
    "the model list",
  );
  await click(button(container, "Edit local-model"));
  await click(button(container, "More options"));
  const editor = container.querySelector<HTMLElement>(".ohb-settings-editor");
  if (!editor) throw new Error("editor not found");
  return editor;
}

describe("silent model metadata refresh in Settings", () => {
  it("T15 rereads the list without a Detecting spinner or loading state", async () => {
    const server = fakeServer(model());
    const container = mount(
      <ModelsSection settings={server.settings} visible />,
    );
    await until(
      () => container.textContent.includes("local-model"),
      "the model list",
    );
    expect(server.getModels).toHaveBeenCalledTimes(1);

    server.next = model(NARROW);
    const release = server.hold();
    await serverChanged(server.settings);
    await until(
      () => server.getModels.mock.calls.length === 2,
      "the reread after the change event",
    );
    // The reread is in flight: the cached list stays as it was.
    expect(container.querySelector("[aria-label='Detecting']")).toBeNull();
    expect(container.querySelector("[role='progressbar']")).toBeNull();
    expect(container.textContent).not.toContain("Loading");
    expect(container.textContent).toContain("local-model");
    expect(container.textContent).not.toContain("Check settings");

    await act(async () => {
      release();
      await Promise.resolve();
    });
    await until(
      () =>
        server.settings.cache.getSnapshot().resources.get("models")?.status ===
        "ready",
      "the reread to settle",
    );
    expect(container.querySelector("[aria-label='Detecting']")).toBeNull();
    expect(container.textContent).not.toContain("Check settings");
  });

  it("T15 updates detected placeholders and keeps an unsaved draft and focus", async () => {
    const server = fakeServer(model());
    const container = mount(
      <ModelsSection settings={server.settings} visible />,
    );
    const editor = await openEditor(container);
    expect(field(editor, "Context window").placeholder).toBe(
      "1,048,576 (detected)",
    );
    expect(field(editor, "Max output").placeholder).toBe("32,768 (detected)");
    const label = field(editor, "Label");
    await type(label, "Draft label");
    expect(document.activeElement).toBe(label);

    server.next = model(NARROW);
    await serverChanged(server.settings);
    await until(
      () => field(editor, "Context window").placeholder === "65,536 (detected)",
      "the new detected context window",
    );
    expect(field(editor, "Max output").placeholder).toBe("8,192 (detected)");
    // Token fields stay automatic; the typed label and its focus survive.
    expect(field(editor, "Context window").value).toBe("");
    expect(field(editor, "Max output").value).toBe("");
    expect(field(editor, "Label")).toBe(label);
    expect(label.value).toBe("Draft label");
    expect(document.activeElement).toBe(label);
    expect(editor.querySelector("[aria-label='Detecting']")).toBeNull();

    await click(button(editor, "Save"));
    expect(server.updateModel).toHaveBeenCalledWith("local", {
      label: "Draft label",
    });
  });

  it("T15b drops a previous context detection failure once a silent refresh succeeds", async () => {
    const server = fakeServer(
      model({
        contextDiscovery: { status: "identified", reason: "discovery-failed" },
      }),
    );
    const container = mount(
      <ModelsSection settings={server.settings} visible />,
    );
    const editor = await openEditor(container);
    expect(editor.textContent).toContain(
      "Context window: Detection failed. Try again.",
    );

    // The daemon cleared contextDiscovery.reason with the new window.
    server.next = model({
      ...NARROW,
      contextDiscovery: { status: "identified" },
    });
    await serverChanged(server.settings);
    await until(
      () => field(editor, "Context window").placeholder === "65,536 (detected)",
      "the refreshed context window",
    );
    expect(editor.textContent).not.toContain("Detection failed");
    expect(editor.querySelector("[aria-label='Detecting']")).toBeNull();
    expect(
      editor.querySelector("[aria-label='Detecting Reasoning Effort']"),
    ).toBeNull();
  });

  it("T14b shows Check settings and the budget warning for a kept Max output override", async () => {
    const server = fakeServer(
      model({ maxOutputTokens: 131_072, effectiveMaxOutputTokens: 131_072 }),
    );
    const container = mount(
      <ModelsSection settings={server.settings} visible />,
    );
    await until(
      () => container.textContent.includes("local-model"),
      "the model list",
    );
    expect(container.textContent).not.toContain("Check settings");

    server.next = model({
      ...NARROW,
      maxOutputTokens: 131_072,
      effectiveMaxOutputTokens: 131_072,
      tokenBudgetIssue: {
        code: "MODEL_TOKEN_LIMITS_INCOMPATIBLE",
        contextWindowTokens: 65_536,
        maxOutputTokens: 131_072,
      },
    });
    await serverChanged(server.settings);
    await until(
      () => container.textContent.includes("Check settings"),
      "the row warning",
    );
    await click(button(container, "Edit local-model"));
    const editor = container.querySelector<HTMLElement>(".ohb-settings-editor");
    expect(editor?.textContent).toContain(
      "Max output (131,072 tokens) doesn't fit the context window (65,536 tokens).",
    );
    // More options opens by itself; the user's override is kept as typed.
    expect(field(container, "Max output").value).toBe("131072");
  });
});
