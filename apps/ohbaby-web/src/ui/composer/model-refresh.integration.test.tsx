// @vitest-environment jsdom
import type { UiCurrentModelConfig, UiSettingsModel } from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createMockSettingsApi } from "../../dev/mock-settings.js";
import { SettingsLayer } from "../../runtime/settings-layer.js";
import { AUTO_LIMITS } from "../../runtime/model-limits.test-support.js";
import { resolveModelEntry, useSettingsModels } from "./model-choice.js";
import { PermissionPolicyControl } from "../permissions/PermissionPolicyControl.js";
import { ModelMenu } from "./ModelMenu.js";
import {
  useReasoning,
  type ReasoningClient,
  type ReasoningState,
} from "./useReasoning.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function render(element: ReactElement): Promise<void> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(element);
    await Promise.resolve();
  });
}

type MenuProps = Parameters<typeof ModelMenu>[0];
const HIDDEN: ReasoningState = { kind: "hidden" };

/** The menu as the session screen mounts it, reading the shared list. */
function MenuHarness(props: Omit<MenuProps, "models">): ReactElement {
  const models = useSettingsModels(props.settings);
  return <ModelMenu {...props} models={models} />;
}

function menu(
  settings: SettingsLayer,
  overrides: Partial<Omit<MenuProps, "models">> = {},
): ReactElement {
  return (
    <MenuHarness
      settings={settings}
      selectedEntryId={undefined}
      onSelect={() => Promise.resolve()}
      fallbackLabel=""
      missing={false}
      onManage={() => undefined}
      onError={() => undefined}
      reasoning={HIDDEN}
      {...overrides}
    />
  );
}

function openMenu(): HTMLButtonElement {
  const trigger =
    document.querySelector<HTMLButtonElement>(".ohb-model-button");
  if (!trigger) throw new Error("Expected model button");
  act(() => {
    trigger.click();
  });
  return trigger;
}

function row(model: string): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".ohb-model-menu-list [role='menuitem']",
    ),
  ].find((item) => item.textContent.includes(model));
  if (!found) throw new Error(`Expected a row for ${model}`);
  return found;
}

it("refreshes the visible model label on external changes without opening its menu", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  await render(menu(settings));
  const before = document.querySelector(".ohb-model-button")?.textContent;
  const models = await api.getModels();
  const other = models.models.find(
    (model) => model.configurationComplete && model.id !== models.active?.id,
  );
  if (!other) throw new Error("Expected another configured model");
  await api.selectModel(other.id);
  await act(async () => {
    settings.invalidate(["model"]);
    await new Promise((resolve) => setTimeout(resolve, 70));
  });
  expect(document.querySelector(".ohb-model-button")?.textContent).not.toBe(
    before,
  );
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    other.model,
  );
});

it("refreshes thinking on focus and tab visibility when there was no event", async () => {
  let model: UiCurrentModelConfig | null = null;
  const client: ReasoningClient = {
    getCurrentModel: () => Promise.resolve(model),
    subscribeEvents: () => () => undefined,
    updateSessionReasoning: vi.fn(),
  };
  function Control(): ReactElement {
    const state = useReasoning(client, null, () => undefined);
    return <div>{state.kind}</div>;
  }
  await render(<Control />);
  expect(document.body.textContent).toBe("hidden");
  model = {
    id: "test-model",
    source: "default",
    provider: "local",
    baseUrl: "http://127.0.0.1:9/v1",
    interfaceProvider: "openai-compatible",
    model: "reasoning",
    ...AUTO_LIMITS,
    contextWindowTokens: 32000,
    reasoning: {
      status: "identified",
      mode: "effort",
      efforts: ["low", "high"],
      supportsDisabled: false,
      default: { enabled: true, effort: "low" },
    },
  };
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();
  });
  expect(document.body.textContent).toBe("choice");
  model = null;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
  });
  expect(document.body.textContent).toBe("hidden");
});

it("does not start another model choice while the previous save is pending", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const settings = new SettingsLayer(api, () => "/test");
  const onSelect = vi.fn(() => held);
  await render(menu(settings, { onSelect }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const trigger = openMenu();
  const choice = document.querySelector<HTMLButtonElement>(
    "[role='group'] [role='menuitem']:not([aria-current])",
  );
  if (!choice) throw new Error("Expected another model choice");
  act(() => {
    choice.click();
  });
  act(() => {
    row("gpt-5.2").click();
  });
  try {
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(onSelect).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => {
      release();
      await held;
    });
  }
});

it("keeps a chat's own model when the default changes, and tags the default", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  const onSelect = vi.fn(() => Promise.resolve());
  await render(menu(settings, { selectedEntryId: "m3", onSelect }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    "gpt-5.2",
  );
  await api.selectModel("m5");
  await act(async () => {
    settings.invalidate(["model"]);
    await new Promise((resolve) => setTimeout(resolve, 70));
  });
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    "gpt-5.2",
  );
  openMenu();
  expect(row("gpt-5.2").getAttribute("aria-current")).toBe("true");
  expect(
    row("claude-sonnet-5-5").querySelector(".ohb-model-default-tag"),
  ).not.toBeNull();
  expect(row("gpt-5.2").querySelector(".ohb-model-default-tag")).toBeNull();
  // Incomplete entries are not offered.
  expect(document.body.textContent).not.toContain("gpt-4.1");
  await act(async () => {
    row("claude-sonnet-5-5").click();
    await onSelect.mock.results[0]?.value;
  });
  expect(onSelect).toHaveBeenCalledWith("m5");
});

it("pins a chat that follows the default when the default is picked", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  const onSelect = vi.fn(() => Promise.resolve());
  await render(menu(settings, { onSelect }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  openMenu();
  const current = document.querySelector<HTMLButtonElement>(
    ".ohb-model-menu-list [aria-current='true']",
  );
  await act(async () => {
    current?.click();
    await onSelect.mock.results[0]?.value;
  });
  expect(onSelect).toHaveBeenCalledWith("m1");
});

it("restores the previous label and reports a failed choice", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  const onError = vi.fn();
  await render(
    menu(settings, {
      selectedEntryId: "m2",
      onSelect: () => Promise.reject(new Error("Model entry not found")),
      onError,
    }),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  openMenu();
  await act(async () => {
    row("gpt-5.2").click();
    await Promise.resolve();
  });
  expect(onError).toHaveBeenCalledOnce();
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    "deepseek-v4.1-pro",
  );
});

it("reads a draft's thinking from its chosen entry and falls back to the entry default", async () => {
  const client: ReasoningClient = {
    getCurrentModel: () => Promise.resolve(null),
    subscribeEvents: () => () => undefined,
    updateSessionReasoning: vi.fn(),
  };
  const first = (
    await createMockSettingsApi("settings", () => Promise.resolve()).getModels()
  ).models.at(0);
  if (!first) throw new Error("Expected a model");
  const entry = {
    ...first,
    reasoning: {
      status: "identified" as const,
      mode: "effort" as const,
      efforts: ["low", "medium", "high"],
      supportsDisabled: true,
      default: { enabled: true, effort: "medium" },
    },
    reasoningDefault: { enabled: true, effort: "high" },
  };
  function Control(): ReactElement {
    const state = useReasoning(client, null, () => undefined, entry);
    return <div>{state.kind === "choice" ? state.value : state.kind}</div>;
  }
  await render(<Control />);
  expect(document.body.textContent).toBe("high");
});

it("switches back to the chat's model while the first switch awaits its echo", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  const onSelect = vi.fn(() => Promise.resolve());
  await render(menu(settings, { selectedEntryId: "m2", onSelect }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  openMenu();
  await act(async () => {
    row("gpt-5.2").click();
    await Promise.resolve();
  });
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    "gpt-5.2",
  );
  expect(row("gpt-5.2").getAttribute("aria-current")).toBe("true");
  await act(async () => {
    row("deepseek-v4.1-pro").click();
    await Promise.resolve();
  });
  expect(onSelect).toHaveBeenLastCalledWith("m2");
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    "deepseek-v4.1-pro",
  );
});

it("keeps an incomplete selected entry visible without offering it or falling back", async () => {
  const api = createMockSettingsApi("settings", () => Promise.resolve());
  const settings = new SettingsLayer(api, () => "/test");
  const models = await api.getModels();
  const chosen = models.models.find((model) => model.id === "m3");
  if (!chosen) throw new Error("Expected another configured model");
  const incomplete = {
    ...chosen,
    baseUrl: "",
    configurationComplete: false,
  };
  const changed = {
    ...models,
    models: models.models.map((model) =>
      model.id === chosen.id ? incomplete : model,
    ),
  };
  await render(
    <ModelMenu
      settings={settings}
      models={changed}
      selectedEntryId={chosen.id}
      onSelect={() => Promise.resolve()}
      fallbackLabel=""
      missing={false}
      onManage={() => undefined}
      onError={() => undefined}
      reasoning={HIDDEN}
    />,
  );
  expect(document.querySelector(".ohb-model-button")?.textContent).toContain(
    chosen.model,
  );
  openMenu();
  expect(
    document.querySelector(".ohb-model-menu-list")?.textContent,
  ).not.toContain(chosen.model);
  // Draft submission must retain this id and let the server report its
  // configuration error, instead of silently submitting with the default.
  expect(resolveModelEntry(changed, chosen.id)?.id).toBe(chosen.id);
  expect(resolveModelEntry(changed, "deleted-entry")?.id).toBe(
    models.active?.id,
  );
});

it.each(["identified", "unknown"] as const)(
  "only clears a draft's thinking when the next model is known incompatible (%s)",
  async (status) => {
    const client: ReasoningClient = {
      getCurrentModel: () => Promise.resolve(null),
      subscribeEvents: () => () => undefined,
      updateSessionReasoning: vi.fn(),
    };
    const first = (
      await createMockSettingsApi("settings", () =>
        Promise.resolve(),
      ).getModels()
    ).models.at(0);
    if (!first) throw new Error("Expected a model");
    const original: UiSettingsModel = {
      ...first,
      reasoning: {
        status: "identified",
        mode: "effort",
        efforts: ["low", "medium", "high"],
        supportsDisabled: true,
        default: { enabled: true, effort: "medium" },
      },
      reasoningDefault: { enabled: true, effort: "medium" },
    };
    const other: UiSettingsModel = {
      ...original,
      id: "other-model",
      reasoning: {
        ...original.reasoning,
        status,
        efforts: status === "identified" ? ["low"] : [],
        default: { enabled: true, effort: "low" },
      },
      reasoningDefault: { enabled: true, effort: "low" },
    };
    const onChange = vi.fn();
    function Control({
      entry,
    }: {
      readonly entry: UiSettingsModel;
    }): ReactElement {
      const state = useReasoning(client, null, onChange, entry);
      return (
        <>
          <output>{state.kind === "choice" ? state.value : state.kind}</output>
          <button
            onClick={() => {
              if (state.kind === "choice") state.select("high");
            }}
          >
            High
          </button>
        </>
      );
    }
    await render(<Control entry={original} />);
    act(() => document.querySelector<HTMLButtonElement>("button")?.click());
    expect(document.querySelector("output")?.textContent).toBe("high");
    await act(async () => {
      root?.render(<Control entry={other} />);
      await Promise.resolve();
    });
    expect(document.querySelector("output")?.textContent).toBe(
      status === "identified" ? "low" : "unknown",
    );
    await act(async () => {
      root?.render(<Control entry={original} />);
      await Promise.resolve();
    });
    expect(document.querySelector("output")?.textContent).toBe(
      status === "identified" ? "medium" : "high",
    );
    expect(onChange).toHaveBeenLastCalledWith(
      status === "identified" ? undefined : { enabled: true, effort: "high" },
    );
    expect(client.updateSessionReasoning).not.toHaveBeenCalled();
  },
);

it.each(["detecting", "unknown"] as const)(
  "keeps a chosen level visible but inactive while Reasoning Effort is %s",
  async (status) => {
    const client: ReasoningClient = {
      getCurrentModel: () => Promise.resolve(null),
      subscribeEvents: () => () => undefined,
      updateSessionReasoning: vi.fn(),
    };
    const first = (
      await createMockSettingsApi("settings", () =>
        Promise.resolve(),
      ).getModels()
    ).models.at(0);
    if (!first) throw new Error("Expected a model");
    const entry: UiSettingsModel = {
      ...first,
      reasoning: { status, efforts: [] },
      reasoningDefault: { enabled: true, effort: "high" },
    };
    const onChange = vi.fn();
    const settings = new SettingsLayer(
      createMockSettingsApi("settings", () => Promise.resolve()),
      () => "/test",
    );
    function Control(): ReactElement {
      const state = useReasoning(client, null, onChange, entry);
      return (
        <>
          {menu(settings, { reasoning: state })}
          <PermissionPolicyControl
            level="default"
            disabled={false}
            onSelectLevel={() => undefined}
          />
        </>
      );
    }
    await render(<Control />);
    // Not presented as a working selection, and the preference is kept.
    expect(document.querySelector(".ohb-model-button-effort")).toBeNull();
    openMenu();
    const effortRow = document.querySelector<HTMLButtonElement>(
      ".ohb-model-effort-row",
    );
    expect(effortRow?.disabled).toBe(true);
    expect(effortRow?.textContent).toContain("high · inactive");
    expect(effortRow?.title ?? "").toContain("high isn't active");
    act(() => {
      document
        .querySelector(".ohb-menu")
        ?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
    });
    expect(document.querySelector(".ohb-model-menu")).toBeNull();
    // More opens the same permission card on phones.
    act(() => {
      document
        .querySelector<HTMLButtonElement>("[aria-label='More controls']")
        ?.click();
    });
    expect(document.body.textContent).not.toContain("Reasoning Effort");
    expect(onChange).not.toHaveBeenCalled();
  },
);

it("keeps known levels usable while Reasoning Effort is detected again", async () => {
  const client: ReasoningClient = {
    getCurrentModel: () => Promise.resolve(null),
    subscribeEvents: () => () => undefined,
    updateSessionReasoning: vi.fn(),
  };
  const first = (
    await createMockSettingsApi("settings", () => Promise.resolve()).getModels()
  ).models.at(0);
  if (!first) throw new Error("Expected a model");
  const entry: UiSettingsModel = {
    ...first,
    reasoning: {
      status: "detecting",
      mode: "effort",
      efforts: ["low", "high"],
      supportsDisabled: false,
      default: { enabled: true, effort: "low" },
    },
    reasoningDefault: { enabled: true, effort: "high" },
  };
  const settings = new SettingsLayer(
    createMockSettingsApi("settings", () => Promise.resolve()),
    () => "/test",
  );
  function Control(): ReactElement {
    const state = useReasoning(client, null, () => undefined, entry);
    return menu(settings, { reasoning: state });
  }
  await render(<Control />);
  expect(document.querySelector(".ohb-model-button-effort")?.textContent).toBe(
    "high",
  );
  openMenu();
  expect(
    document
      .querySelector("[aria-label='Effort, high']")
      ?.hasAttribute("disabled"),
  ).toBe(false);
});
