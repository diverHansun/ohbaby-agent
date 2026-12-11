import { render } from "ink-testing-library";
import type {
  CoreAPI,
  UiConnectModelInput,
  UiCurrentModelConfig,
  UiEventHandler,
} from "ohbaby-sdk";
import { describe, expect, it, vi } from "vitest";
import { ConnectPanel } from "./connect-panel.js";

async function key(
  app: ReturnType<typeof render>,
  value: string,
): Promise<void> {
  app.stdin.write(value);
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe("ConnectPanel protocols", () => {
  it("previews output from the live context edit before saving", async () => {
    const connectModel = vi.fn(() => Promise.resolve({ saved: true }));
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() =>
        Promise.resolve({
          provider: "fixture",
          model: "model",
          baseUrl: "https://fixture.test/v1",
          interfaceProvider: "openai-compatible",
          detectedContextWindowTokens: 65_536,
          effectiveContextWindowTokens: 65_536,
          effectiveMaxOutputTokens: 16_384,
          contextDiscovery: { status: "identified" },
        }),
      ),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    try {
      await until(() => (app.lastFrame() ?? "").includes("65,536 (detected)"));
      for (let index = 0; index < 5; index += 1) await key(app, "\u001b[B");
      await key(app, "\r");
      await key(app, "0");
      expect(app.lastFrame()).toContain("16,384 (default)");
      await key(app, "\b");
      await key(app, "16384");
      expect(app.lastFrame()).toContain("4,096 (default)");
      expect(connectModel).not.toHaveBeenCalled();
      await key(app, "\u001b");
      expect(app.lastFrame()).toContain("16,384 (default)");
    } finally {
      app.unmount();
    }
  });
  it.each(["baseUrl", "model"] as const)(
    "keeps Thinking and detected output on their own route when editing %s",
    async (field) => {
      let handler: UiEventHandler = () => undefined;
      let current: UiCurrentModelConfig = {
        id: "fixture",
        source: "default",
        provider: "fixture",
        model: "model",
        baseUrl: "https://fixture.test/v1",
        interfaceProvider: "openai-compatible",
        detectedContextWindowTokens: 128_000,
        effectiveContextWindowTokens: 128_000,
        detectedMaxOutputTokens: 16_384,
        effectiveMaxOutputTokens: 16_384,
        contextDiscovery: { status: "identified" },
        reasoning: {
          mode: "effort",
          status: "identified",
          supportsDisabled: true,
          efforts: ["low", "high"],
          default: { enabled: true },
        },
      };
      const connectModel = vi.fn((_input: UiConnectModelInput) =>
        Promise.resolve({ saved: true }),
      );
      const probeModelContextWindow = vi.fn();
      const client = {
        connectModel,
        getCurrentModel: () => Promise.resolve(current),
        probeModelContextWindow,
      } as unknown as CoreAPI;
      const app = render(
        <ConnectPanel
          client={client}
          subscribeEvents={(next) => {
            handler = next;
            return (): void => undefined;
          }}
          onClose={vi.fn()}
          runtime={{ kind: "idle" }}
        />,
      );
      try {
        await until(() => /Thinking\s+On/.test(app.lastFrame() ?? ""));
        expect(app.lastFrame()).toMatch(
          /Max output tokens\s+16,384 \(detected\)/,
        );
        if (field === "model") {
          // An explicit switch edit on the old route must not leak either.
          await key(app, "\u001b[A");
          await key(app, "\r");
          await key(app, "\u001b[B");
          await key(app, "\r");
          expect(connectModel.mock.calls[0]?.[0].reasoning).toEqual({
            enabled: false,
          });
          current = {
            ...current,
            reasoning: {
              status: "identified",
              mode: "effort",
              supportsDisabled: true,
              efforts: ["low", "high"],
              default: { enabled: false },
            },
          };
          handler({ type: "model.invalidated" });
          await until(() => /Thinking\s+Off/.test(app.lastFrame() ?? ""));
          for (let index = 0; index < 4; index++) await key(app, "\u001b[A");
        } else {
          await key(app, "\u001b[B");
        }
        await key(app, "\r");
        await key(app, field === "baseUrl" ? "/next" : "-next");
        expect(app.lastFrame()).not.toContain("Thinking");
        expect(app.lastFrame()).toMatch(
          /Max output tokens\s+32,768 \(default\)/,
        );
        await key(app, "\r");
        const routed = connectModel.mock.lastCall?.[0];
        expect(routed).not.toHaveProperty("reasoning");
        expect(routed?.[field]).toBe(
          field === "baseUrl" ? "https://fixture.test/v1/next" : "model-next",
        );
        current = {
          ...current,
          [field]: routed?.[field],
          reasoning: {
            status: "detecting",
            mode: "binary",
            supportsDisabled: false,
            efforts: [],
            default: { enabled: false },
          },
        };
        handler({ type: "model.invalidated" });
        await until(() => /Thinking\s+Off/.test(app.lastFrame() ?? ""));
        expect(probeModelContextWindow).not.toHaveBeenCalled();
      } finally {
        app.unmount();
      }
    },
  );

  it("refreshes automatic evidence without replacing an in-progress override draft", async () => {
    let handler: UiEventHandler = () => undefined;
    let detected = 100000;
    const connectModel = vi.fn((_input: unknown) =>
      Promise.resolve({ saved: true }),
    );
    const getCurrentModel = vi.fn(() =>
      Promise.resolve({
        provider: "fixture",
        model: "model",
        baseUrl: "https://fixture.test/v1",
        interfaceProvider: "openai-compatible",
        detectedContextWindowTokens: detected,
        contextDiscovery: { status: "identified" },
        effectiveContextWindowTokens: detected,
        effectiveMaxOutputTokens: 32768,
      }),
    );
    const client = {
      connectModel,
      getCurrentModel,
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        subscribeEvents={(next) => {
          handler = next;
          return (): void => undefined;
        }}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await until(() => (app.lastFrame() ?? "").includes("100,000 (detected)"));
    detected = 200000;
    handler({ type: "model.invalidated" });
    // An empty field shows the refreshed automatic value.
    await until(() => (app.lastFrame() ?? "").includes("200,000 (detected)"));
    for (let index = 0; index < 5; index += 1) await key(app, "\u001b[B");
    await key(app, "\r");
    await key(app, "100000");
    detected = 300000;
    handler({ type: "model.invalidated" });
    await until(() => getCurrentModel.mock.calls.length >= 3);
    // A refresh during editing keeps the typed override.
    expect(app.lastFrame()).toContain("100000");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ contextWindowTokens: 100000 }),
    );
    app.unmount();
  });

  it("T16 follows a silent window shrink while another field is being edited", async () => {
    let handler: UiEventHandler = () => undefined;
    let detected = { context: 1_048_576, output: 32_768 };
    const connectModel = vi.fn((_input: UiConnectModelInput) =>
      Promise.resolve({ saved: true }),
    );
    const getCurrentModel = vi.fn(() =>
      Promise.resolve({
        provider: "fixture",
        model: "model",
        baseUrl: "https://fixture.test/v1",
        interfaceProvider: "openai-compatible",
        detectedContextWindowTokens: detected.context,
        detectedMaxOutputTokens: detected.output,
        contextDiscovery: { status: "identified" },
        effectiveContextWindowTokens: detected.context,
        effectiveMaxOutputTokens: detected.output,
      }),
    );
    const app = render(
      <ConnectPanel
        client={{ connectModel, getCurrentModel } as unknown as CoreAPI}
        subscribeEvents={(next) => {
          handler = next;
          return (): void => undefined;
        }}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await until(() => (app.lastFrame() ?? "").includes("1,048,576 (detected)"));
    expect(app.lastFrame()).toContain("32,768 (detected)");
    await key(app, "\u001b[B");
    await key(app, "\u001b[B"); // API key env
    await key(app, "\r");
    await key(app, "LOCAL_KEY");

    // The silent refresh rewrote model.json; watchFile sends model.invalidated.
    detected = { context: 65_536, output: 8_192 };
    handler({ type: "model.invalidated" });
    await until(() => (app.lastFrame() ?? "").includes("65,536 (detected)"));
    const frame = app.lastFrame() ?? "";
    expect(frame).toContain("8,192 (detected)");
    expect(frame).not.toContain("1,048,576");
    expect(frame).toContain("LOCAL_KEY");
    expect(connectModel).not.toHaveBeenCalled();

    await key(app, "\r");
    await until(() => connectModel.mock.calls.length === 1);
    const [saved] = connectModel.mock.calls[0] ?? [];
    expect(saved).toMatchObject({ apiKeyEnv: "LOCAL_KEY", model: "model" });
    // Placeholders are evidence, not overrides.
    expect(saved).not.toHaveProperty("contextWindowTokens");
    expect(saved).not.toHaveProperty("maxOutputTokens");
    app.unmount();
  });

  it("shows automatic capacity and cleanup notice without saving effective values", async () => {
    const connectModel = vi.fn((_input: unknown) =>
      Promise.resolve({ saved: true }),
    );
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() =>
        Promise.resolve({
          provider: "fixture",
          model: "model",
          baseUrl: "https://fixture.test/v1",
          interfaceProvider: "anthropic",
          effectiveContextWindowTokens: 1000000,
          effectiveMaxOutputTokens: 32768,
          detectedContextWindowTokens: 1000000,
          contextDiscovery: {
            status: "identified",
            reason: "Latest lookup failed",
          },
          reasoningNotice: "unsupported-anthropic-effort-cleared",
        }),
      ),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await until(() => (app.lastFrame() ?? "").includes("fixture"));
    expect(app.lastFrame()).toContain("1,000,000 (detected)");
    expect(app.lastFrame()).toContain("32,768 (default)");
    expect(app.lastFrame()).toMatch(/Reasoning Effort.*cleared/);
    expect(app.lastFrame()).not.toContain("32768");
    await key(app, "\r");
    await key(app, "\r");
    expect(connectModel).not.toHaveBeenCalled();
    await key(app, "\r");
    await key(app, "2");
    await key(app, "\r");
    expect(connectModel).toHaveBeenCalledWith(
      expect.not.objectContaining({ contextWindowTokens: 1000000 }),
    );
    expect(connectModel.mock.calls[0]?.[0]).not.toHaveProperty(
      "maxOutputTokens",
    );
    expect(app.lastFrame()).toContain("1,000,000 (default)");
    expect(app.lastFrame()).not.toContain("1,000,000 (detected)");
    app.unmount();
  });

  it("sends null when saved token overrides are cleared and preserves the other override", async () => {
    const connectModel = vi.fn((_input: unknown) =>
      Promise.resolve({ saved: true }),
    );
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() =>
        Promise.resolve({
          provider: "fixture",
          model: "model",
          baseUrl: "https://fixture.test/v1",
          interfaceProvider: "openai-compatible",
          contextWindowTokens: 48000,
          maxOutputTokens: 4096,
          effectiveContextWindowTokens: 48000,
          effectiveMaxOutputTokens: 4096,
          contextDiscovery: { status: "unknown" },
        }),
      ),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await until(() => (app.lastFrame() ?? "").includes("fixture"));
    for (let index = 0; index < 5; index += 1) await key(app, "\u001b[B");
    await key(app, "\r");
    for (let index = 0; index < 5; index += 1) await key(app, "\b");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        contextWindowTokens: null,
        maxOutputTokens: 4096,
      }),
    );
    await key(app, "\u001b[B");
    await key(app, "\r");
    for (let index = 0; index < 4; index += 1) await key(app, "\b");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxOutputTokens: null }),
    );
    app.unmount();
  });

  it("shows a request-path warning before saving and still passes the URL through", async () => {
    const connectModel = vi.fn(() => Promise.resolve({ saved: true }));
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() =>
        Promise.resolve({
          provider: "fixture",
          model: "model",
          baseUrl: "https://fixture.test/v1",
          interfaceProvider: "openai-compatible",
          contextWindowTokens: 8192,
          effectiveContextWindowTokens: 8192,
          effectiveMaxOutputTokens: 4096,
          contextDiscovery: { status: "unknown" },
        }),
      ),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await until(() =>
      (app.lastFrame() ?? "").includes("https://fixture.test/v1"),
    );
    app.stdin.write("\u001b[6~");
    await until(() => (app.lastFrame() ?? "").includes("> Base URL"));
    app.stdin.write("\r");
    await until(() => (app.lastFrame() ?? "").includes("[editing]"));
    app.stdin.write("/chat/completions");
    await until(() => (app.lastFrame() ?? "").includes("/chat/completions"));
    expect(app.lastFrame()).toMatch(/request path/i);
    app.stdin.write("\r");
    await until(() => connectModel.mock.calls.length === 1);
    expect(connectModel).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://fixture.test/v1/chat/completions",
      }),
    );
    app.unmount();
  });
  it("distinguishes selected and active edit rows without color, and keeps page navigation", async () => {
    const client = {
      connectModel: vi.fn(() => Promise.resolve({ saved: true })),
      getCurrentModel: vi.fn(() => Promise.resolve(null)),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await key(app, "");
    expect(app.lastFrame()).toContain("> Provider");
    expect(app.lastFrame()).not.toContain("[editing]");
    await key(app, "\r");
    expect(app.lastFrame()).toContain("[editing]");
    expect(app.lastFrame()).toContain("▏");
    await key(app, "fixture");
    await key(app, "\r");
    expect(app.lastFrame()).not.toContain("[editing]");
    await key(app, "\u001b[6~");
    expect(app.lastFrame()).toContain("> Base URL");
    await key(app, "\u001b[5~");
    expect(app.lastFrame()).toContain("> Provider");
    app.unmount();
  });

  it("masks an active secret edit while showing the caret", async () => {
    const client = {
      connectModel: vi.fn(() => Promise.resolve({ saved: true })),
      getCurrentModel: vi.fn(() => Promise.resolve(null)),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await key(app, "");
    for (let index = 0; index < 3; index += 1) await key(app, "\u001b[6~");
    await key(app, "\r");
    await key(app, "secret-fixture");
    expect(app.lastFrame()).toContain("**************▏");
    expect(app.lastFrame()).not.toContain("secret-fixture");
    app.unmount();
  });
  it("infers a missing protocol once when the initial URL is committed", async () => {
    const connectModel = vi.fn(() => Promise.resolve({ saved: true }));
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() => Promise.resolve(null)),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await key(app, "");
    await key(app, "\r");
    await key(app, "fixture");
    await key(app, "\r");
    await key(app, "\u001B[B");
    await key(app, "\r");
    await key(app, "https://fixture.test/anthropic");
    await key(app, "\r");
    await key(app, "\r");
    await key(app, "/v1");
    await key(app, "\r");
    expect(app.lastFrame()).toContain("anthropic");
    // Replace the URL using backspaces, then commit a different URL.
    await key(app, "\r");
    for (const _character of "https://fixture.test/anthropic/v1")
      await key(app, "\b");
    await key(app, "https://fixture.test/v1");
    await key(app, "\r");
    for (let index = 0; index < 3; index += 1) await key(app, "\u001B[B");
    await key(app, "\r");
    await key(app, "model");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ interfaceProvider: "anthropic" }),
    );
    app.unmount();
  });

  it("preserves Responses when editing another field and commits only protocol choices", async () => {
    const connectModel = vi.fn(() => Promise.resolve({ saved: true }));
    const client = {
      connectModel,
      getCurrentModel: vi.fn(() =>
        Promise.resolve({
          provider: "fixture",
          model: "model",
          baseUrl: "https://fixture.test/v1",
          interfaceProvider: "openai-responses",
          contextWindowTokens: 8192,
          effectiveContextWindowTokens: 8192,
          effectiveMaxOutputTokens: 4096,
          contextDiscovery: { status: "unknown" },
        }),
      ),
    } as unknown as CoreAPI;
    const app = render(
      <ConnectPanel
        client={client}
        onClose={vi.fn()}
        runtime={{ kind: "idle" }}
      />,
    );
    await key(app, "");
    expect(app.lastFrame()).toContain("openai-responses");
    await key(app, "\r");
    await key(app, "2");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ interfaceProvider: "openai-responses" }),
    );
    await key(app, "\u001B[A"); // appended protocol row
    await key(app, "\r");
    expect(app.lastFrame()).toContain("openai-compatible");
    expect(app.lastFrame()).toContain("openai-responses");
    expect(app.lastFrame()).toContain("anthropic");
    await key(app, "invalid-protocol");
    await key(app, "\u001B[B");
    await key(app, "\u001B"); // cancel
    expect(connectModel).toHaveBeenCalledTimes(1);
    await key(app, "\r");
    await key(app, "\u001B[B");
    await key(app, "\r");
    expect(connectModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ interfaceProvider: "anthropic" }),
    );
    expect(app.lastFrame()).not.toContain("invalid-protocol");
    app.unmount();
  });
});

async function until(
  predicate: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}
