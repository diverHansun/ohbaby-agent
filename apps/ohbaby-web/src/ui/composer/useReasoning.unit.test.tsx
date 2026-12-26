// @vitest-environment jsdom
import type {
  UiCurrentModelConfig,
  UiReasoningCapabilityView,
  UiReasoningConfig,
  UiSession,
  UiSettingsModel,
} from "ohbaby-sdk";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AUTO_LIMITS } from "../../runtime/model-limits.test-support.js";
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

const effortView: UiReasoningCapabilityView = {
  status: "identified",
  mode: "effort",
  supportsDisabled: true,
  efforts: ["low", "high"],
  default: { enabled: true, effort: "low" },
};

const session: UiSession = {
  id: "session_1",
  title: "chat",
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  messages: [],
};

function entry(
  reasoning: UiReasoningCapabilityView,
  reasoningDefault?: UiReasoningConfig,
): UiSettingsModel {
  return {
    id: "model",
    provider: "p",
    model: "m",
    apiKeyConfigured: true,
    configurationComplete: true,
    effectiveContextWindowTokens: 128_000,
    effectiveMaxOutputTokens: 8_000,
    contextDiscovery: { status: "identified" },
    reasoning,
    ...(reasoningDefault ? { reasoningDefault } : {}),
  };
}

function client(view: UiReasoningCapabilityView | undefined): ReasoningClient {
  const model: UiCurrentModelConfig | null = view
    ? {
        id: "model",
        source: "default",
        ...AUTO_LIMITS,
        provider: "p",
        model: "m",
        baseUrl: "https://p.test",
        interfaceProvider: "openai-compatible",
        reasoning: view,
      }
    : null;
  return {
    getCurrentModel: vi.fn(() => Promise.resolve(model)),
    subscribeEvents: () => () => undefined,
    updateSessionReasoning: vi.fn<ReasoningClient["updateSessionReasoning"]>(
      (input) =>
        Promise.resolve({
          ...session,
          reasoning: input.reasoning ?? undefined,
        }),
    ),
  };
}

/** Renders the hook and returns a reader for its latest state. */
async function mount(
  backend: ReasoningClient,
  chat: UiSession | null,
  model?: UiSettingsModel,
  onChange: (reasoning: UiReasoningConfig | undefined) => void = vi.fn(),
): Promise<() => ReasoningState> {
  let state: ReasoningState = { kind: "hidden" };
  function Probe(): ReactElement | null {
    state = useReasoning(backend, chat, onChange, model);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<Probe />);
    await Promise.resolve();
  });
  return () => state;
}

it("hides Effort for a draft whose model has Thinking off (T28)", async () => {
  const read = await mount(
    client(undefined),
    null,
    entry(effortView, { enabled: false, effort: "high" }),
  );
  expect(read()).toEqual({ kind: "hidden" });
});

it("hides Effort while detecting again when the entry has Thinking off (T28)", async () => {
  const detecting: UiReasoningCapabilityView = {
    status: "detecting",
    mode: "effort",
    supportsDisabled: true,
    efforts: ["low", "high"],
  };
  const read = await mount(
    client(detecting),
    { ...session, reasoning: { effort: "high" } },
    entry(detecting, { enabled: false }),
  );
  expect(read()).toEqual({ kind: "hidden" });
});

it("hides Effort when the merged model default has Thinking off", async () => {
  const read = await mount(
    client({ ...effortView, default: { enabled: false } }),
    { ...session, reasoning: { effort: "high" } },
  );
  expect(read()).toEqual({ kind: "hidden" });
});

it("hides Effort for a model that only switches thinking on and off (D7)", async () => {
  const binary: UiReasoningCapabilityView = {
    status: "identified",
    mode: "binary",
    supportsDisabled: true,
    efforts: [],
    default: { enabled: true },
  };
  const read = await mount(client(binary), session);
  expect(read()).toEqual({ kind: "hidden" });
});

it("offers only levels and saves just the effort when Thinking is on (T14)", async () => {
  const backend = client(effortView);
  const onChange = vi.fn();
  const read = await mount(
    backend,
    // An old session preference still carrying `enabled` shows its effort.
    { ...session, reasoning: { enabled: false, effort: "high" } },
    undefined,
    onChange,
  );
  const state = read();
  if (state.kind !== "choice")
    throw new Error(`Expected a choice, got ${state.kind}`);
  expect(state.value).toBe("high");
  expect(state.options.map((option) => option.value)).toEqual(["low", "high"]);
  await act(async () => {
    state.select("low");
    await Promise.resolve();
  });
  expect(onChange).toHaveBeenLastCalledWith({ effort: "low" });
  expect(backend.updateSessionReasoning).toHaveBeenCalledWith({
    sessionId: session.id,
    reasoning: { effort: "low" },
  });
});

it("restores the last saved effort when the next choice fails before the session echo", async () => {
  const backend = client({ ...effortView, efforts: ["low", "medium", "high"] });
  vi.mocked(backend.updateSessionReasoning)
    .mockResolvedValueOnce({ ...session, reasoning: { effort: "medium" } })
    .mockRejectedValueOnce(new Error("effort rejected"));
  const read = await mount(backend, session);
  const state = read();
  if (state.kind !== "choice") throw new Error("Missing effort menu");
  await act(async () => {
    state.select("medium");
    state.select("high");
    await Promise.resolve();
  });
  expect(read()).toMatchObject({ value: "medium", error: "effort rejected" });
});
