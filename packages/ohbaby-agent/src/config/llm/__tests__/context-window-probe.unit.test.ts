import { describe, expect, it, vi } from "vitest";
import {
  buildModelMetadataUrl,
  catalogMediaInputs,
  extractContextWindowTokens,
  probeContextWindow,
  type ProbeContextWindowInput,
  type ProbeContextWindowResult,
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

  async function probeCatalogEntry(
    interfaceProvider: ProbeContextWindowInput["interfaceProvider"],
    entry: { id: string } & Record<string, unknown>,
  ): Promise<ProbeContextWindowResult> {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(Response.json({ data: [entry] })),
    );
    try {
      return await probeContextWindow({
        apiKey: "fixture",
        baseUrl: "https://example.invalid/v1",
        interfaceProvider,
        model: entry.id,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  }

  describe.each(["openai-compatible", "openai-responses"] as const)(
    "%s output limits",
    (interfaceProvider) => {
      it.each([
        [
          {
            max_output_tokens: "16384",
            max_completion_tokens: 8_192,
            max_tokens: 4_096,
          },
          16_384,
        ],
        [{ max_completion_tokens: "8192", max_tokens: 4_096 }, 8_192],
        [{ max_tokens: "4096" }, 4_096],
      ] as const)(
        "reads a positive top-level output limit from %j",
        async (fields, output) => {
          const probe = await probeCatalogEntry(interfaceProvider, {
            id: "fixture",
            ...fields,
          });
          expect(probe.maxOutputTokens).toBe(output);
          expect(probe.contextWindowTokens).toBeUndefined();
        },
      );

      it("ignores nested output limits", async () => {
        const probe = await probeCatalogEntry(interfaceProvider, {
          id: "fixture",
          top_provider: { max_completion_tokens: 8_192 },
          limit: { output: 8_192 },
        });
        expect(probe.maxOutputTokens).toBeUndefined();
      });

      it.each([0, null, -1, 1.5, "none"])(
        "skips an invalid output limit (%j) at each priority",
        async (invalid) => {
          const entry = {
            id: "fixture",
            max_output_tokens: invalid,
            max_completion_tokens: 8_192,
            max_tokens: 4_096,
          };
          const second = await probeCatalogEntry(interfaceProvider, entry);
          expect(second.maxOutputTokens).toBe(8_192);

          const third = await probeCatalogEntry(interfaceProvider, {
            ...entry,
            max_completion_tokens: invalid,
          });
          expect(third.maxOutputTokens).toBe(4_096);

          const none = await probeCatalogEntry(interfaceProvider, {
            ...entry,
            max_completion_tokens: invalid,
            max_tokens: invalid,
          });
          expect(none.maxOutputTokens).toBeUndefined();
        },
      );

      it("reads ZenMux context and output limits independently", async () => {
        const entry = {
          id: "deepseek/deepseek-v4.1-flash",
          context_length: 1_000_000,
          max_tokens: 384_000,
        };
        await expect(
          probeCatalogEntry(interfaceProvider, entry),
        ).resolves.toMatchObject({
          contextWindowTokens: 1_000_000,
          maxOutputTokens: 384_000,
        });
      });
    },
  );

  it.each([
    [
      {
        max_tokens: "64000",
        max_output_tokens: 32_000,
        max_completion_tokens: 16_000,
      },
      64_000,
    ],
    [
      {
        max_tokens: null,
        max_output_tokens: 32_000,
        max_completion_tokens: 16_000,
      },
      32_000,
    ],
    [{ max_tokens: 0, max_output_tokens: 32_000 }, 32_000],
    [{ max_tokens: -1, max_output_tokens: 32_000 }, 32_000],
    [{ max_tokens: 1.5, max_output_tokens: 32_000 }, 32_000],
    [{ max_tokens: "none", max_output_tokens: 32_000 }, 32_000],
    [
      { max_tokens: 0, max_output_tokens: null, max_completion_tokens: 16_000 },
      16_000,
    ],
    [{ max_completion_tokens: 16_000 }, 16_000],
    [
      { max_tokens: -1, max_output_tokens: 1.5, max_completion_tokens: "none" },
      undefined,
    ],
  ] as const)(
    "reads the Anthropic output limit from %j",
    async (fields, output) => {
      const entry = {
        id: "fixture",
        max_input_tokens: 200_000,
        ...fields,
      };
      const probe = await probeCatalogEntry("anthropic", entry);
      expect(probe.contextWindowTokens).toBe(200_000);
      expect(probe.maxOutputTokens).toBe(output);
    },
  );

  it("reads Magpie Anthropic context and output limits independently", async () => {
    const entry = {
      id: "auto/claude-opus-5-5",
      context_length: 1_000_000,
      max_output_tokens: 128_000,
    };
    await expect(probeCatalogEntry("anthropic", entry)).resolves.toMatchObject({
      contextWindowTokens: 1_000_000,
      maxOutputTokens: 128_000,
    });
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
