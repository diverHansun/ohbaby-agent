import { describe, expect, expectTypeOf, it } from "vitest";
import { automaticTokenLimitText, defaultMaxOutputTokens } from "../index.js";
import {
  connectUrlPathWarning,
  inferConnectModelInterfaceProvider,
} from "./connect-model.js";
import type {
  UiConnectModelInput,
  UiConnectModelInterfaceProvider,
  UiCurrentModelInterfaceProvider,
  UiModelSettingsNumericView,
  UiProbeModelContextWindowInput,
  UiProbeModelContextWindowResult,
  UiReasoningConfig,
} from "./connect-model.js";

describe("automatic token limits", () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 1],
    [4_096, 1_024],
    [16_387, 4_096],
    [131_072, 32_768],
    [1_000_000, 32_768],
  ])("defaults a %i context window to %i output tokens", (context, output) => {
    expect(defaultMaxOutputTokens(context)).toBe(output);
  });

  it.each([
    [128_000, 16_384, 16_384],
    [128_000, undefined, 32_000],
    [16_384, 65_536, 4_096],
    [1_000_000, 8_192, 8_192],
    [128_000, 0, 32_000],
    [128_000, -10, 32_000],
    [128_000, 1.5, 32_000],
    [128_000, Number.NaN, 32_000],
  ])(
    "defaults context %i with detected output %s to %i",
    (context, detected, expected) => {
      expect(defaultMaxOutputTokens(context, detected)).toBe(expected);
    },
  );

  it.each([
    [16_384, "16,384 (detected)"],
    [32_000, "32,000 (detected)"],
    [65_536, "32,000 (default)"],
    [undefined, "32,000 (default)"],
  ])(
    "labels output evidence %s by whether it sets the automatic limit",
    (detectedMaxOutputTokens, expected) => {
      expect(
        automaticTokenLimitText("maxOutputTokens", {
          effectiveContextWindowTokens: 128_000,
          detectedMaxOutputTokens,
        }),
      ).toBe(expected);
    },
  );

  it("formats the output default from effective, detected or fallback context", () => {
    const view = {
      detectedContextWindowTokens: 65_536,
      contextDiscovery: { status: "detecting" },
    } as const;
    expect(
      automaticTokenLimitText("maxOutputTokens", {
        ...view,
        effectiveContextWindowTokens: 16_384,
      }),
    ).toBe("4,096 (default)");
    expect(automaticTokenLimitText("maxOutputTokens", view)).toBe(
      "16,384 (default)",
    );
    expect(automaticTokenLimitText("maxOutputTokens")).toBe("32,768 (default)");
  });
});

describe("model interface-provider UI boundary", () => {
  it("makes raw output evidence optional in settings and draft probes", () => {
    expectTypeOf<
      Pick<UiModelSettingsNumericView, "detectedMaxOutputTokens">
    >().toEqualTypeOf<{ readonly detectedMaxOutputTokens?: number }>();
    expectTypeOf<
      Pick<UiProbeModelContextWindowResult, "maxOutputTokens">
    >().toEqualTypeOf<{ readonly maxOutputTokens?: number }>();
  });
  it("lets connect set model reasoning without accepting null", () => {
    expectTypeOf<UiConnectModelInput["reasoning"]>().toEqualTypeOf<
      UiReasoningConfig | undefined
    >();
  });
  it("accepts the same three protocols for current, connect and probe", () => {
    expectTypeOf<UiConnectModelInterfaceProvider>().toEqualTypeOf<
      "openai-compatible" | "openai-responses" | "anthropic"
    >();
    expectTypeOf<UiCurrentModelInterfaceProvider>().toEqualTypeOf<UiConnectModelInterfaceProvider>();
    expectTypeOf<
      UiConnectModelInput["interfaceProvider"]
    >().toEqualTypeOf<UiConnectModelInterfaceProvider>();
    expectTypeOf<
      UiProbeModelContextWindowInput["interfaceProvider"]
    >().toEqualTypeOf<UiConnectModelInterfaceProvider>();
    const choice: UiConnectModelInterfaceProvider = "openai-responses";
    expect(choice).toBe("openai-responses");
  });
  it("keeps legacy URL inference and defaults OpenAI to Chat", () => {
    expect(
      inferConnectModelInterfaceProvider("https://api.openai.com/v1"),
    ).toBe("openai-compatible");
    expect(
      inferConnectModelInterfaceProvider("https://api.anthropic.com"),
    ).toBe("anthropic");
  });
  it.each([
    ["openai-compatible", "https://example.test/v1/chat/completions"],
    ["openai-responses", "https://example.test/v1/responses/"],
    ["anthropic", "https://example.test/v1/messages"],
  ] as const)(
    "warns when %s base URL already includes its request path",
    (protocol, url) => {
      expect(connectUrlPathWarning(url, protocol)).toMatch(/request path/i);
    },
  );
  it.each(["openai-compatible", "openai-responses"] as const)(
    "does not warn for ZenMux /api/v1 with %s",
    (protocol) => {
      expect(
        connectUrlPathWarning("https://zenmux.ai/api/v1", protocol),
      ).toBeUndefined();
    },
  );
  it("warns for the ZenMux Anthropic /api/v1 route observed failing in a full Claude request", () => {
    expect(
      connectUrlPathWarning(
        "https://zenmux.ai/api/v1",
        "anthropic",
        "anthropic/claude-sonnet-5",
      ),
    ).toContain("https://zenmux.ai/api/anthropic");
    expect(
      connectUrlPathWarning(
        "https://zenmux.ai/api/anthropic",
        "anthropic",
        "anthropic/claude-sonnet-5",
      ),
    ).toBeUndefined();
    expect(
      connectUrlPathWarning(
        "https://other.example/api/v1",
        "anthropic",
        "anthropic/claude-sonnet-5",
      ),
    ).toBeUndefined();
    expect(
      connectUrlPathWarning(
        "https://zenmux.ai/api/v1",
        "anthropic",
        "anthropic/other-model",
      ),
    ).toBeUndefined();
  });
  it("does not warn when a path contains a resource name without ending in it", () => {
    expect(
      connectUrlPathWarning(
        "https://example.test/responses/proxy",
        "openai-responses",
      ),
    ).toBeUndefined();
  });
  it("warns when a Responses client receives a Chat completions resource URL", () => {
    expect(
      connectUrlPathWarning(
        "https://gateway.example/v1/chat/completions",
        "openai-responses",
      ),
    ).toMatch(/request path/i);
  });
});
