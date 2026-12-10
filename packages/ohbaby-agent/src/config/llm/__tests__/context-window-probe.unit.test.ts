import { describe, expect, it, vi } from "vitest";
import {
  buildModelMetadataUrl,
  catalogMediaInputs,
  extractContextWindowTokens,
  probeContextWindow,
} from "../context-window-probe.js";

describe("context window metadata probe helpers", () => {
  it("does not start a metadata request after cancellation", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        probeContextWindow({
          apiKey: "secret",
          baseUrl: "https://api.example.com/v1",
          interfaceProvider: "openai-compatible",
          model: "model",
          signal: AbortSignal.abort(),
        }),
      ).resolves.toMatchObject({ reasoningReason: "cancelled" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("builds Anthropic-compatible model metadata URLs from common base URL shapes", () => {
    expect(
      buildModelMetadataUrl({
        baseUrl: "https://zenmux.ai/api/anthropic",
        interfaceProvider: "anthropic",
      }),
    ).toBe("https://zenmux.ai/api/anthropic/v1/models");
    expect(
      buildModelMetadataUrl({
        baseUrl: "https://zenmux.ai/api/anthropic/v1",
        interfaceProvider: "anthropic",
      }),
    ).toBe("https://zenmux.ai/api/anthropic/v1/models");
    expect(
      buildModelMetadataUrl({
        baseUrl: "https://zenmux.ai/api/anthropic/v1/messages",
        interfaceProvider: "anthropic",
      }),
    ).toBe("https://zenmux.ai/api/anthropic/v1/models");
  });

  it("builds OpenAI-compatible model metadata URLs from common base URL shapes", () => {
    expect(
      buildModelMetadataUrl({
        baseUrl: "https://api.example.com/v1",
        interfaceProvider: "openai-compatible",
      }),
    ).toBe("https://api.example.com/v1/models");
    expect(
      buildModelMetadataUrl({
        baseUrl: "https://api.example.com/v1/chat/completions",
        interfaceProvider: "openai-compatible",
      }),
    ).toBe("https://api.example.com/v1/models");
  });

  it("extracts input context fields and ignores output token fields", () => {
    expect(extractContextWindowTokens({ context_length: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ contextWindow: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ context_window: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ context_window_tokens: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ max_input_tokens: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ max_context_tokens: 262_144 })).toBe(
      262_144,
    );
    expect(extractContextWindowTokens({ max_tokens: 16_384 })).toBeUndefined();
  });

  it.each([
    [{ max_output_tokens: 16_384 }, 16_384],
    [{ max_output_tokens: 16_384, max_completion_tokens: 8_192 }, 16_384],
    [{ max_completion_tokens: 8_192 }, 8_192],
    [{ max_output_tokens: 0, max_completion_tokens: 8_192 }, 8_192],
    [{ max_output_tokens: null, max_completion_tokens: 8_192 }, 8_192],
    [{ max_tokens: 16_384 }, undefined],
    [{ max_output_tokens: 0 }, undefined],
    [{ max_output_tokens: -1 }, undefined],
    [{ max_output_tokens: 1.5 }, undefined],
    [{ max_output_tokens: null }, undefined],
    [{ max_output_tokens: "none" }, undefined],
    [{ max_output_tokens: "16384" }, 16_384],
    [
      {
        top_provider: { max_completion_tokens: 8_192 },
        limit: { output: 8_192 },
      },
      undefined,
    ],
  ] as const)(
    "reads only positive top-level OpenAI output limits from %j",
    async (fields, output) => {
      for (const interfaceProvider of [
        "openai-compatible",
        "openai-responses",
      ] as const) {
        vi.stubGlobal("fetch", () =>
          Promise.resolve(
            Response.json({
              data: [{ id: "fixture", ...fields }],
            }),
          ),
        );
        try {
          const probe = await probeContextWindow({
            apiKey: "fixture",
            baseUrl: "https://example.invalid/v1",
            interfaceProvider,
            model: "fixture",
          });
          expect(probe.maxOutputTokens).toBe(output);
          expect(probe.contextWindowTokens).toBeUndefined();
        } finally {
          vi.unstubAllGlobals();
        }
      }
    },
  );

  it("reads Anthropic input and output limits independently", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json({
          data: [
            {
              id: "fixture",
              max_tokens: 64_000,
              max_input_tokens: 200_000,
              max_output_tokens: 1,
            },
          ],
        }),
      ),
    );
    try {
      await expect(
        probeContextWindow({
          apiKey: "fixture",
          baseUrl: "https://example.invalid/v1",
          interfaceProvider: "anthropic",
          model: "fixture",
        }),
      ).resolves.toMatchObject({
        contextWindowTokens: 200_000,
        maxOutputTokens: 64_000,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { meta: { n_ctx: 16_384 } },
    { meta: { n_ctx: 16_384 }, context_length: 1_048_576 },
    { meta: { n_ctx: "16384" } },
  ])("reads the running context window from $meta", (entry) => {
    expect(extractContextWindowTokens(entry)).toBe(16_384);
  });

  it.each([
    { n_ctx: 0 },
    { n_ctx: -1 },
    { n_ctx: 1.5 },
    { n_ctx: "abc" },
    Object.assign([], { n_ctx: 16_384 }),
    null,
    "16384",
  ])(
    "falls back to the top-level context for malformed metadata %j",
    (meta) => {
      expect(extractContextWindowTokens({ meta, max_model_len: 65_536 })).toBe(
        65_536,
      );
    },
  );

  it("does not use the training context window as runtime evidence", () => {
    expect(
      extractContextWindowTokens({ meta: { n_ctx_train: 262_144 } }),
    ).toBeUndefined();
  });

  // oMLX and vLLM report context in the standard catalog as max_model_len.
  it.each([
    { entry: { max_model_len: 262_144 }, expected: 262_144 },
    { entry: { max_model_len: "262144" }, expected: 262_144 },
    {
      entry: { context_length: 128_000, max_model_len: 262_144 },
      expected: 128_000,
    },
    { entry: { max_model_len: 0 }, expected: undefined },
    { entry: { max_model_len: -1 }, expected: undefined },
    { entry: { max_model_len: "abc" }, expected: undefined },
  ])("reads catalog entry $entry as $expected", async ({ entry, expected }) => {
    expect(extractContextWindowTokens(entry)).toBe(expected);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ id: "local", ...entry }] })),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const result = await probeContextWindow({
        apiKey: "secret",
        baseUrl: "https://api.example.com/v1",
        interfaceProvider: "openai-compatible",
        model: "local",
      });
      expect(result.contextWindowTokens).toBe(expected);
      expect(result.warning === undefined).toBe(expected !== undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prefers an exact model id over an earlier fuzzy match", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              context_length: 128_000,
              max_output_tokens: 4_096,
              id: "openai/gpt-4o-2024-11-20",
            },
            {
              context_length: 1_000_000,
              max_output_tokens: 16_384,
              id: "openai/gpt-4.1",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      await expect(
        probeContextWindow({
          apiKey: "secret",
          baseUrl: "https://api.example.com/v1",
          interfaceProvider: "openai-compatible",
          model: "openai/gpt-4.1",
        }),
      ).resolves.toMatchObject({
        contextWindowTokens: 1_000_000,
        maxOutputTokens: 16_384,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects provider-prefixed fuzzy matches as context evidence", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [{ context_length: 262_144, id: "moonshotai/kimi-k2.6" }],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const warning: unknown = expect.any(String);
      await expect(
        probeContextWindow({
          apiKey: "secret",
          baseUrl: "https://zenmux.ai/api/anthropic",
          interfaceProvider: "anthropic",
          model: "kimi-2.6",
        }),
      ).resolves.toEqual({
        reasoningReason: "model-not-found",
        warning,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not treat broad digit substrings as a fuzzy model match", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              context_length: 200_000,
              id: "anthropic/claude-3-5-sonnet-20240620",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      await expect(
        probeContextWindow({
          apiKey: "secret",
          baseUrl: "https://api.example.com/v1",
          interfaceProvider: "openai-compatible",
          model: "claude-sonnet-4.6",
        }),
      ).resolves.toMatchObject({
        warning:
          "Unable to detect model context window from metadata; using the configured fallback.",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("records Anthropic's per-input declaration without inferring undeclared modalities", () => {
  for (const supported of [true, false]) {
    expect(
      catalogMediaInputs({ capabilities: { image_input: { supported } } }),
    ).toEqual({
      image: supported ? "supported" : "unsupported",
      audio: "unknown",
      video: "unknown",
    });
  }
  expect(catalogMediaInputs({ modalities: { output: ["image"] } }).image).toBe(
    "unknown",
  );
});
