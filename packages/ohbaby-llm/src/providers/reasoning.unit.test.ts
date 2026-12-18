import { resolveReviewRequestSettings } from "../client/review-settings.js";
import { ConfigError } from "../config/types.js";
import { describe, expect, it, vi } from "vitest";
import { createInterfaceProvider } from "./index.js";
import {
  capabilitiesFor,
  compatibleReasoningPreference,
  hasUnsupportedAnthropicEffortPreference,
  mergeReasoningIntent,
  orderedReasoningEfforts,
  resolveRequestReasoning,
  toAnthropicReasoningWire,
  toChatReasoningWire,
  toResponsesReasoningWire,
  type ResolveRequestReasoningOptions,
} from "./reasoning.js";
import type { ReasoningCapabilities } from "../config/types.js";
const openai = {
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  interfaceProvider: "openai-responses" as const,
  model: "gpt-5.2",
  maxTokens: 8192,
};
const custom = (
  capabilities: ReasoningCapabilities,
): ResolveRequestReasoningOptions => ({
  ...openai,
  provider: "custom",
  baseUrl: "https://custom.example/v1",
  model: "custom-model",
  modelProfiles: [
    {
      provider: "custom",
      model: "custom-model",
      contextWindowTokens: 128000,
      reasoningCapabilities: capabilities,
    },
  ],
});
const effort = {
  mode: "effort",
  wire: "openai",
  supportsDisabled: true,
  efforts: ["low", "medium", "high"],
  temperature: "disabled-only",
} as const;

describe("request reasoning resolution", () => {
  it("sends product on/medium by default with explicit provenance retained", () => {
    const result = resolveRequestReasoning(openai);
    expect(result.intent).toEqual({
      enabled: true,
      effort: "medium",
      explicit: { enabled: false, effort: false },
    });
    expect(toResponsesReasoningWire(result)).toEqual({
      reasoning: { effort: "medium" },
      include: ["reasoning.encrypted_content"],
    });
  });
  it("merges fields before defaults and keeps disabled preferences out of wire", () => {
    const result = resolveRequestReasoning({
      ...openai,
      reasoning: { enabled: false, effort: "high" },
      override: { effort: "future-tier" },
    });
    expect(result.intent).toEqual({
      enabled: false,
      effort: "future-tier",
      explicit: { enabled: true, effort: true },
    });
    expect(toResponsesReasoningWire(result)).toEqual({
      reasoning: { effort: "none" },
    });
  });
  it("retains provenance across inheritance without mutating the parent", () => {
    const inherited = mergeReasoningIntent(undefined, { effort: "high" });
    const child = resolveRequestReasoning({
      ...openai,
      reasoning: inherited,
      override: { enabled: false },
    });
    expect(child.intent.explicit).toEqual({ enabled: true, effort: true });
    expect(inherited).toEqual({
      enabled: true,
      effort: "high",
      explicit: { enabled: false, effort: true },
    });
    expect(Object.isFrozen(child.intent)).toBe(true);
    expect(Object.isFrozen(child.intent.explicit)).toBe(true);
  });
  it("title disables while context summary inherits high", () => {
    expect(
      resolveRequestReasoning({
        ...openai,
        reasoning: { effort: "high" },
        purpose: "session-title",
      }).mode,
    ).toBe("disabled");
    expect(
      resolveRequestReasoning({
        ...openai,
        reasoning: { effort: "high" },
        purpose: "context-summary",
      }).effort,
    ).toBe("high");
  });
  it("rejects unsupported effort and only accepts an explicit map", () => {
    const target = custom({ ...effort, efforts: ["low", "high"] });
    expect(resolveRequestReasoning(target).effort).toBe("low");
    expect(() =>
      resolveRequestReasoning({ ...target, reasoning: { effort: "medium" } }),
    ).toThrow(/medium.*low.*high/);
    expect(
      resolveRequestReasoning({
        ...custom({
          ...effort,
          efforts: ["low", "high"],
          effortMap: { medium: "high" },
        }),
        reasoning: { effort: "medium" },
      }).effort,
    ).toBe("high");
  });
  it("binary default is enabled without claiming medium; explicit effort fails", () => {
    const target = {
      ...custom({
        mode: "binary",
        wire: "enable-thinking",
        supportsDisabled: true,
      }),
      interfaceProvider: "openai-compatible" as const,
    };
    const result = resolveRequestReasoning(target);
    expect(result.mode).toBe("binary");
    expect(result.effort).toBeUndefined();
    expect(toChatReasoningWire(result)).toEqual({ enable_thinking: true });
    expect(() =>
      resolveRequestReasoning({ ...target, reasoning: { effort: "medium" } }),
    ).toThrow(/only.*on\/off|binary/i);
  });
  it("nonreasoning defaults stay usable and explicit enabled or effort fail", () => {
    const target = { ...openai, model: "gpt-4o" };
    expect(toResponsesReasoningWire(resolveRequestReasoning(target))).toEqual(
      {},
    );
    expect(() =>
      resolveRequestReasoning({ ...target, reasoning: { enabled: true } }),
    ).toThrow(/does not support reasoning/);
    expect(() =>
      resolveRequestReasoning({
        ...target,
        reasoning: mergeReasoningIntent(undefined, { effort: "medium" }),
      }),
    ).toThrow(/does not support reasoning/);
  });
  it.each([
    { model: "gpt-5.2-unknown" },
    { baseUrl: "https://unverified.example/v1" },
    { interfaceProvider: "anthropic" as const },
  ])(
    "does not infer capabilities from similar names or arbitrary endpoints %j",
    (patch) => {
      expect(resolveRequestReasoning({ ...openai, ...patch }).mode).toBe(
        "service-default",
      );
    },
  );
  it("fails before the request if disabled or explicit temperature is unsupported", () => {
    expect(() =>
      resolveRequestReasoning({
        ...custom({ ...effort, supportsDisabled: false }),
        reasoning: { enabled: false },
      }),
    ).toThrow(/cannot disable/);
    expect(() =>
      resolveRequestReasoning({ ...openai, temperature: 0.2 }),
    ).toThrow(/temperature.*remove/i);
    expect(
      resolveRequestReasoning({
        ...openai,
        reasoning: { enabled: false },
        temperature: 0.2,
      }).mode,
    ).toBe("disabled");
  });
  it("accepts Sonnet 4.6 max and rejects unknown strength without lowering it", () => {
    const target = {
      ...openai,
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      interfaceProvider: "anthropic" as const,
      model: "claude-sonnet-4-6",
    };
    expect(
      toAnthropicReasoningWire(
        resolveRequestReasoning({ ...target, reasoning: { effort: "max" } }),
      ),
    ).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "max" },
    });
    expect(() =>
      resolveRequestReasoning({ ...target, reasoning: { effort: "xhigh" } }),
    ).toThrow(/Unsupported reasoning effort/);
  });
  it("maps adaptive and explicit budget configurations with bounded output", () => {
    const adaptive = resolveRequestReasoning({
      ...custom({ ...effort, wire: "anthropic-adaptive" }),
      interfaceProvider: "anthropic",
    });
    expect(toAnthropicReasoningWire(adaptive)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
    const budget = {
      ...custom({
        ...effort,
        wire: "anthropic-budget",
        budgets: { low: 1024, medium: 4096, high: 8192 },
        minBudgetTokens: 1024,
      }),
      interfaceProvider: "anthropic" as const,
    };
    expect(toAnthropicReasoningWire(resolveRequestReasoning(budget))).toEqual({
      thinking: { type: "enabled", budget_tokens: 4096 },
    });
    expect(() =>
      resolveRequestReasoning({ ...budget, maxTokens: 4096 }),
    ).toThrow(/budget.*maxTokens/i);
    expect(
      toAnthropicReasoningWire(
        resolveRequestReasoning({
          ...budget,
          reasoning: { enabled: false, effort: "future" },
        }),
      ),
    ).toEqual({ thinking: { type: "disabled" } });
  });
  it.each([32_768, 65_536])(
    "preserves fixed thinking budget %i without a 32K cap",
    (thinkingBudget) => {
      const input = {
        ...custom({
          ...effort,
          wire: "anthropic-budget",
          budgets: { medium: thinkingBudget },
          minBudgetTokens: 1024,
        }),
        interfaceProvider: "anthropic" as const,
        maxTokens: 16_384 + thinkingBudget,
      };
      expect(toAnthropicReasoningWire(resolveRequestReasoning(input))).toEqual({
        thinking: { type: "enabled", budget_tokens: thinkingBudget },
      });
      for (const maxTokens of [thinkingBudget - 1, thinkingBudget]) {
        expect(() => resolveRequestReasoning({ ...input, maxTokens })).toThrow(
          /budget.*maxTokens/i,
        );
      }
    },
  );
});

describe("Stage C reliable defaults and service defaults", () => {
  it.each(["agent-step", "context-summary", "session-title"] as const)(
    "unknown %s preserves preference and omits controls",
    (purpose) => {
      const resolved = resolveRequestReasoning({
        ...openai,
        model: "unknown",
        reasoning: { enabled: false, effort: "high" },
        purpose,
      });
      expect(resolved.mode).toBe("service-default");
      expect(resolved.intent.effort).toBe("high");
      expect(toChatReasoningWire(resolved)).toEqual({});
      expect(toAnthropicReasoningWire(resolved)).toEqual({});
      expect(toResponsesReasoningWire(resolved)).toEqual({
        include: ["reasoning.encrypted_content"],
      });
    },
  );
  it("chooses medium then confirmed default then stable lowest order", () => {
    expect(
      resolveRequestReasoning(custom({ ...effort, defaultEffort: "high" }))
        .effort,
    ).toBe("medium");
    expect(
      resolveRequestReasoning(
        custom({ ...effort, efforts: ["high", "low"], defaultEffort: "high" }),
      ).effort,
    ).toBe("high");
    expect(
      resolveRequestReasoning(
        custom({ ...effort, efforts: ["high", "minimal", "low"] }),
      ).effort,
    ).toBe("minimal");
    expect(
      resolveRequestReasoning(
        custom({
          ...effort,
          efforts: ["deep", "fast"],
          effortOrder: ["fast", "deep"],
        }),
      ).effort,
    ).toBe("fast");
    expect(
      resolveRequestReasoning(custom({ ...effort, efforts: ["deep", "fast"] }))
        .mode,
    ).toBe("service-default");
  });
  it("does not bypass malformed config or invalid temperature on unknown", () => {
    expect(() =>
      resolveRequestReasoning({
        ...openai,
        model: "unknown",
        temperature: NaN,
      }),
    ).toThrow(/temperature/i);
    expect(() =>
      resolveRequestReasoning({
        ...openai,
        model: "unknown",
        reasoning: { effort: "" },
      }),
    ).toThrow();
  });
  it("always-on title stays sendable and invalid explicit effort remains rejected", () => {
    expect(
      resolveRequestReasoning({
        ...custom({ ...effort, supportsDisabled: false }),
        purpose: "session-title",
      }).effort,
    ).toBe("medium");
    expect(() =>
      resolveRequestReasoning({
        ...openai,
        purpose: "session-title",
        reasoning: { effort: "wrong" },
      }),
    ).toThrow(/Unsupported/);
  });
});

describe("official route rules ignore provider labels", () => {
  it.each([
    [
      "https://api.openai.com/v1/",
      "gpt-5.2",
      "openai-responses",
      "openai",
      ["low", "medium", "high", "xhigh"],
    ],
    [
      "https://api.anthropic.com/v1",
      "claude-sonnet-4-6",
      "anthropic",
      "anthropic-adaptive",
      ["low", "medium", "high", "max"],
    ],
    [
      "https://zenmux.ai/api/v1",
      "deepseek/deepseek-v4-flash",
      "openai-compatible",
      "reasoning",
      ["high", "max"],
    ],
    [
      "https://zenmux.ai/api/v1",
      "openai/gpt-5.6-luna",
      "openai-responses",
      "openai",
      ["low", "medium", "high", "xhigh", "max"],
    ],
    [
      "https://zenmux.ai/api/anthropic",
      "anthropic/claude-sonnet-5",
      "anthropic",
      "anthropic-adaptive",
      ["low", "medium", "high", "xhigh", "max"],
    ],
  ] as const)(
    "matches %s %s %s under a custom label",
    (baseUrl, model, interfaceProvider, wire, efforts) => {
      expect(
        capabilitiesFor({
          provider: "My upstream / alias",
          baseUrl,
          model,
          interfaceProvider,
          maxTokens: 8192,
        }).capability,
      ).toMatchObject({ mode: "effort", wire, efforts });
    },
  );
});

it("official builtins outrank old automatic profiles while explicit overrides remain authoritative", () => {
  const profile = {
    provider: "alias",
    model: "gpt-5.2",
    contextWindowTokens: 128000,
    reasoningCapabilities: {
      mode: "none",
      wire: "none",
      supportsDisabled: true,
    } as const,
  };
  const route = { ...openai, provider: "alias" };
  expect(
    capabilitiesFor({
      ...route,
      modelProfiles: [
        { ...profile, reasoningCapabilitySource: "active-probe" },
      ],
    }).source,
  ).toBe("builtin:openai/gpt-5.2");
  expect(
    capabilitiesFor({ ...route, modelProfiles: [profile] }).capability?.mode,
  ).toBe("none");
});

describe("effective Anthropic adaptive capabilities", () => {
  const adaptive = (
    capability: ReasoningCapabilities,
  ): ResolveRequestReasoningOptions => ({
    ...custom(capability),
    interfaceProvider: "anthropic",
  });
  it("filters unsendable evidence without changing raw evidence or legal mappings", () => {
    const raw: ReasoningCapabilities = {
      ...effort,
      wire: "anthropic-adaptive",
      efforts: ["minimal", "low", "high", "max"],
      defaultEffort: "minimal",
      effortOrder: ["minimal", "high", "low", "max"],
      effortMap: { minimal: "low", custom: "minimal" },
    };
    const target = adaptive(raw);
    const result = capabilitiesFor(target);
    expect(result.source).toBe("local-model-profile");
    expect(result.capability).toEqual({
      ...effort,
      wire: "anthropic-adaptive",
      efforts: ["low", "high", "max"],
      effortOrder: ["high", "low", "max"],
      effortMap: { minimal: "low" },
    });
    expect(raw.efforts).toEqual(["minimal", "low", "high", "max"]);
    expect(
      toAnthropicReasoningWire(
        resolveRequestReasoning({
          ...target,
          reasoning: { effort: "minimal" },
        }),
      ),
    ).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(
      hasUnsupportedAnthropicEffortPreference({
        ...target,
        reasoning: { effort: "minimal" },
      }),
    ).toBe(false);
    expect(
      hasUnsupportedAnthropicEffortPreference({
        ...target,
        reasoning: { effort: "custom" },
      }),
    ).toBe(true);
  });
  it("returns unknown for minimal-only evidence but still detects an incompatible stored preference", () => {
    const target = {
      ...adaptive({
        ...effort,
        wire: "anthropic-adaptive",
        efforts: ["minimal"],
      }),
      reasoning: { effort: "minimal" },
    };
    expect(capabilitiesFor(target)).toEqual({ source: "unknown" });
    expect(resolveRequestReasoning(target).mode).toBe("service-default");
    expect(toAnthropicReasoningWire(resolveRequestReasoning(target))).toEqual(
      {},
    );
    expect(hasUnsupportedAnthropicEffortPreference(target)).toBe(true);
  });
  it("rejects unsupported explicit preferences when legal adaptive capability remains", () => {
    const target = adaptive({
      ...effort,
      wire: "anthropic-adaptive",
      efforts: ["minimal", "high"],
    });
    expect(() =>
      resolveRequestReasoning({ ...target, reasoning: { effort: "minimal" } }),
    ).toThrow(/Unsupported reasoning effort/);
  });
  it("does not clear budget, binary, or disabled preferences", () => {
    for (const capability of [
      {
        ...effort,
        wire: "anthropic-budget",
        efforts: ["minimal"],
        budgets: { minimal: 1024 },
      },
      { mode: "binary", wire: "thinking", supportsDisabled: true },
    ] as ReasoningCapabilities[]) {
      const target = adaptive(capability);
      expect(capabilitiesFor(target).capability).toEqual(capability);
      expect(
        hasUnsupportedAnthropicEffortPreference({
          ...target,
          reasoning: { effort: "minimal" },
        }),
      ).toBe(false);
    }
    expect(
      hasUnsupportedAnthropicEffortPreference({
        ...adaptive({
          ...effort,
          wire: "anthropic-adaptive",
          efforts: ["minimal"],
        }),
        reasoning: { enabled: false, effort: "minimal" },
      }),
    ).toBe(false);
  });
});

it("filters after source precedence, including explicit minimal-only overrides of builtins", () => {
  const route: ResolveRequestReasoningOptions = {
    provider: "alias",
    model: "claude-sonnet-4-6",
    interfaceProvider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    maxTokens: 32768,
    reasoning: { effort: "minimal" },
  };
  const profile = {
    provider: "alias",
    model: route.model,
    contextWindowTokens: 300000,
    reasoningCapabilities: {
      mode: "effort",
      wire: "anthropic-adaptive",
      supportsDisabled: true,
      efforts: ["minimal"],
    } as const,
  };
  expect(
    capabilitiesFor({
      ...route,
      modelProfiles: [
        { ...profile, reasoningCapabilitySource: "active-probe" },
      ],
    }).source,
  ).toBe("builtin:anthropic/adaptive-thinking");
  expect(capabilitiesFor({ ...route, modelProfiles: [profile] })).toEqual({
    source: "unknown",
  });
  expect(
    hasUnsupportedAnthropicEffortPreference({
      ...route,
      modelProfiles: [profile],
    }),
  ).toBe(true);
  for (const source of ["model-metadata", "active-probe"] as const) {
    const options = {
      ...route,
      baseUrl: "https://custom.example",
      modelProfiles: [
        {
          ...profile,
          reasoningCapabilitySource: source,
          reasoningCapabilities: {
            ...profile.reasoningCapabilities,
            efforts: ["minimal", "high"],
          },
        },
      ],
    };
    expect(capabilitiesFor(options)).toMatchObject({
      source,
      capability: { efforts: ["high"] },
    });
  }
});

it.each(["openai", "reasoning", "anthropic-adaptive"] as const)(
  "serializes effective %s capability through the real SDK transport",
  async (wire) => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        bodies.push(
          JSON.parse(init?.body as string) as Record<string, unknown>,
        );
        return await Promise.resolve(
          new Response(
            wire === "anthropic-adaptive"
              ? [
                  {
                    type: "message_start",
                    message: {
                      id: "fixture",
                      type: "message",
                      role: "assistant",
                      model: "fixture-model",
                      content: [],
                      stop_reason: null,
                      stop_sequence: null,
                      usage: { input_tokens: 1, output_tokens: 0 },
                    },
                  },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn", stop_sequence: null },
                    usage: { output_tokens: 1 },
                  },
                  { type: "message_stop" },
                ]
                  .map(
                    (event) =>
                      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                  )
                  .join("")
              : "data: [DONE]\n\n",
            {
              headers: { "content-type": "text/event-stream" },
            },
          ),
        );
      });
    try {
      const interfaceProvider =
        wire === "anthropic-adaptive" ? "anthropic" : "openai-compatible";
      const provider = createInterfaceProvider({
        id: "fixture",
        apiKey: "fixture",
        baseUrl: "https://fixture.invalid",
        interfaceProvider,
      });
      const options: ResolveRequestReasoningOptions = {
        ...custom({
          ...effort,
          wire,
          efforts: ["minimal", "low", "high"],
          effortMap:
            wire === "anthropic-adaptive" ? { minimal: "low" } : undefined,
        }),
        interfaceProvider,
        reasoning: {
          effort: wire === "anthropic-adaptive" ? "minimal" : "high",
        },
      };
      const stream = await provider.streamResponse({
        model: "fixture-model",
        messages: [{ role: "user", content: "hello" }],
        maxTokens: 32768,
        promptCache: { strategy: "observe-only", reason: "fixture" },
        reasoning: resolveRequestReasoning(options),
      });
      for await (const _event of stream) {
        /* consume SDK stream */
      }
      expect(bodies).toHaveLength(1);
      if (wire === "anthropic-adaptive")
        expect(bodies[0]).toMatchObject({
          thinking: { type: "adaptive" },
          output_config: { effort: "low" },
          max_tokens: 32768,
        });
      else
        expect(bodies[0]).toMatchObject(
          wire === "openai"
            ? { reasoning_effort: "high" }
            : { reasoning: { enabled: true, effort: "high" } },
        );
    } finally {
      fetch.mockRestore();
    }
  },
);

describe("extension efforts and own-property map lookups", () => {
  it("preserves extension efforts and order on Anthropic adaptive while keeping minimal migration", () => {
    const target: ResolveRequestReasoningOptions = {
      ...custom({
        ...effort,
        wire: "anthropic-adaptive",
        efforts: ["minimal", "low", "ultra", "turbo-3", "HIGH"],
        effortOrder: ["minimal", "turbo-3", "low", "HIGH", "ultra"],
        effortMap: { minimal: "low", legacy: "minimal" },
      }),
      interfaceProvider: "anthropic",
    };
    const { capability } = capabilitiesFor(target);
    expect(capability).toMatchObject({
      efforts: ["low", "ultra", "turbo-3", "HIGH"],
      effortOrder: ["turbo-3", "low", "HIGH", "ultra"],
      effortMap: { minimal: "low" },
    });
    expect(capability ? orderedReasoningEfforts(capability) : []).toEqual([
      "turbo-3",
      "low",
      "HIGH",
      "ultra",
    ]);
    expect(
      toAnthropicReasoningWire(
        resolveRequestReasoning({
          ...target,
          reasoning: { effort: "turbo-3" },
        }),
      ),
    ).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "turbo-3" },
    });
    expect(
      hasUnsupportedAnthropicEffortPreference({
        ...target,
        reasoning: { effort: "minimal" },
      }),
    ).toBe(false);
    expect(
      hasUnsupportedAnthropicEffortPreference({
        ...target,
        reasoning: { effort: "legacy" },
      }),
    ).toBe(true);
  });

  it("ignores Object.prototype keys during effortMap and budgets lookup", () => {
    const capability: ReasoningCapabilities = {
      ...effort,
      wire: "anthropic-adaptive",
      efforts: ["low", "toString", "constructor"],
      effortOrder: ["low", "toString", "constructor"],
      effortMap: { medium: "low" },
    };
    const target: ResolveRequestReasoningOptions = {
      ...custom(capability),
      interfaceProvider: "anthropic",
    };
    for (const label of ["toString", "constructor"]) {
      expect(compatibleReasoningPreference({ effort: label }, capability)).toBe(
        true,
      );
      expect(
        hasUnsupportedAnthropicEffortPreference({
          ...target,
          reasoning: { effort: label },
        }),
      ).toBe(false);
      expect(
        resolveRequestReasoning({ ...target, reasoning: { effort: label } })
          .effort,
      ).toBe(label);
    }
    expect(() =>
      resolveRequestReasoning({
        ...custom({
          ...effort,
          wire: "anthropic-budget",
          efforts: ["toString", "low"],
          budgets: { low: 2048 },
        }),
        interfaceProvider: "anthropic",
        reasoning: { effort: "toString" },
      }),
    ).toThrow(/budget/i);
  });

  it.each([
    ["openai-compatible", "openai", { reasoning_effort: "turbo-3" }],
    [
      "openai-responses",
      "openai",
      {
        reasoning: { effort: "turbo-3" },
        include: ["reasoning.encrypted_content"],
      },
    ],
    [
      "anthropic",
      "anthropic-adaptive",
      { thinking: { type: "adaptive" }, output_config: { effort: "turbo-3" } },
    ],
  ] as const)(
    "sends approved extension effort verbatim over %s SDK without retry or downgrade on 400",
    async (interfaceProvider, wire, expectedWire) => {
      const bodies: Record<string, unknown>[] = [];
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_url, init) => {
          bodies.push(
            JSON.parse(init?.body as string) as Record<string, unknown>,
          );
          return await Promise.resolve(
            Response.json(
              { error: { message: "rejected effort" } },
              { status: 400 },
            ),
          );
        });
      try {
        const provider = createInterfaceProvider({
          id: "fixture",
          apiKey: "fixture",
          baseUrl: "https://fixture.invalid",
          interfaceProvider,
        });
        const reasoning = resolveRequestReasoning({
          ...custom({
            ...effort,
            wire,
            supportsDisabled: false,
            efforts: ["low", "turbo-3"],
            effortOrder: ["low", "turbo-3"],
          }),
          interfaceProvider,
          reasoning: { effort: "turbo-3" },
        });
        await expect(
          provider.streamResponse({
            model: "fixture-model",
            messages: [{ role: "user", content: "hello" }],
            maxTokens: 32768,
            promptCache: { strategy: "observe-only", reason: "fixture" },
            reasoning,
          }),
        ).rejects.toThrow(/rejected effort|400/i);
        expect(bodies).toHaveLength(1);
        expect(bodies[0]).toMatchObject(expectedWire);
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it("still blocks minimal and disabled sentinels at provider serializers", async () => {
    const req = (
      wire: ReasoningCapabilities["wire"],
      bad: string,
    ): Parameters<
      ReturnType<typeof createInterfaceProvider>["streamResponse"]
    >[0] => ({
      model: "fixture-model",
      messages: [{ role: "user", content: "hello" }],
      maxTokens: 128,
      promptCache: { strategy: "observe-only", reason: "fixture" },
      reasoning: {
        intent: {
          enabled: true,
          effort: bad,
          explicit: { enabled: true, effort: true },
        },
        mode: "effort",
        wire,
        effort: bad,
        capabilitySource: "fixture",
      },
    });
    const responses = createInterfaceProvider({
      id: "fixture",
      apiKey: "fixture",
      baseUrl: "https://fixture.invalid",
      interfaceProvider: "openai-responses",
    });
    await expect(
      responses.streamResponse(req("openai", "off")),
    ).rejects.toThrow(/unsupported Responses reasoning effort/i);

    const anthropic = createInterfaceProvider({
      id: "fixture",
      apiKey: "fixture",
      baseUrl: "https://fixture.invalid",
      interfaceProvider: "anthropic",
    });
    for (const bad of ["minimal", "off"]) {
      expect(() =>
        anthropic.streamResponse(req("anthropic-adaptive", bad)),
      ).toThrow(/Unsupported Anthropic output effort/);
    }
  });
});

describe("auto-review reasoning", () => {
  const review = (
    options: ResolveRequestReasoningOptions,
  ): ReturnType<typeof resolveRequestReasoning> =>
    resolveRequestReasoning({ ...options, purpose: "auto-review" });
  const budget = (
    budgets: Record<string, number>,
  ): ResolveRequestReasoningOptions => ({
    ...custom({
      ...effort,
      wire: "anthropic-budget",
      budgets,
      minBudgetTokens: 1536,
    }),
    interfaceProvider: "anthropic",
    reasoning: { effort: "high" },
  });

  it.each(["high", "xhigh", "max"])("lowers %s to medium", (level) => {
    const options = custom({
      ...effort,
      efforts: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(review({ ...options, reasoning: { effort: level } }).effort).toBe(
      "medium",
    );
  });
  it("uses the highest available lower tier, respecting effective effort and model order", () => {
    expect(
      review({
        ...custom({ ...effort, efforts: ["high", "low"] }),
        reasoning: { effort: "high" },
      }).effort,
    ).toBe("low");
    expect(
      review(
        custom({ ...effort, efforts: ["high", "low"], defaultEffort: "high" }),
      ).effort,
    ).toBe("low");
    expect(
      review({
        ...custom({
          ...effort,
          efforts: ["deep", "medium", "fast"],
          effortOrder: ["fast", "medium", "deep"],
        }),
        reasoning: { effort: "deep" },
      }).effort,
    ).toBe("medium");
    expect(
      review({
        ...custom({ ...effort, effortMap: { high: "low", medium: "medium" } }),
        reasoning: { effort: "high" },
      }).effort,
    ).toBe("low");
  });
  it("keeps disabled, lower, binary and unknown configurations unchanged", () => {
    const cases: ResolveRequestReasoningOptions[] = [
      ...["minimal", "low", "medium"].map((level) => ({
        ...openai,
        model: "gpt-5",
        reasoning: { effort: level },
      })),
      { ...openai, reasoning: { enabled: false, effort: "high" } },
      { ...openai, model: "unknown" },
      { ...openai, model: "gpt-4.1" },
      {
        ...custom({ mode: "binary", wire: "thinking", supportsDisabled: true }),
        interfaceProvider: "openai-compatible",
      },
      {
        ...custom({ ...effort, efforts: ["high", "max"] }),
        reasoning: { effort: "max" },
      },
    ];
    for (const options of cases)
      expect(review(options)).toEqual(resolveRequestReasoning(options));
  });
  it("validates the original selection and temperature before applying the cap", () => {
    expect(() => review({ ...openai, reasoning: { effort: "max" } })).toThrow(
      ConfigError,
    );
    expect(() => review({ ...openai, temperature: 1 })).toThrow(ConfigError);
    expect(() => review(budget({ high: 8192, medium: 2048 }))).toThrow(
      ConfigError,
    );
  });
  it.each([undefined, 1024, 1536.5, 8192, 9000])(
    "keeps the valid original if the target budget is invalid: %j",
    (medium) => {
      expect(
        review(
          budget(
            medium === undefined ? { high: 4096 } : { high: 4096, medium },
          ),
        ),
      ).toMatchObject({ effort: "high", budgetTokens: 4096 });
    },
  );
  it("falls back on an invalid downgrade mapping but rejects a broken selected mapping", () => {
    const config = custom({ ...effort, effortMap: { medium: "unknown" } });
    expect(review({ ...config, reasoning: { effort: "high" } }).effort).toBe(
      "high",
    );
    expect(() =>
      review({ ...config, reasoning: { effort: "medium" } }),
    ).toThrow(ConfigError);
  });
  it("does not guess missing effort mappings or accept a remapping above medium", () => {
    const maps: Record<string, string>[] = [
      { high: "high" },
      { medium: "high" },
    ];
    for (const effortMap of maps) {
      const config = {
        ...custom({ ...effort, effortMap }),
        reasoning: { effort: "high" },
      };
      expect(review(config)).toEqual(resolveRequestReasoning(config));
    }
  });
  it.each([
    [8192, 4096, 2048, 4096],
    [12000, 8192, 6000, 7024],
    [2000, 1900, 1800, 2000],
  ])(
    "prepares one immutable review with max=%i, high=%i, medium=%i and output=%i",
    (maxTokens, high, medium, expected) => {
      const config = Object.freeze({ ...budget({ high, medium }), maxTokens });
      const provider = createInterfaceProvider({
        id: "fixture",
        apiKey: "fixture",
        baseUrl: config.baseUrl,
        interfaceProvider: "anthropic",
      });
      const settings = resolveReviewRequestSettings({ config, provider });
      expect(settings).toMatchObject({
        model: config.model,
        maxTokens: expected,
        reasoning: { effort: "medium", budgetTokens: medium },
      });
      expect(settings).not.toHaveProperty("temperature");
      expect(config.reasoning).toEqual({ effort: "high" });
      expect(resolveRequestReasoning(config).budgetTokens).toBe(high);
    },
  );
  it("preserves an explicit zero temperature and caps small non-reasoning outputs", () => {
    const config = {
      ...openai,
      model: "gpt-4.1",
      temperature: 0,
      maxTokens: 1100,
    };
    const provider = createInterfaceProvider({
      id: "fixture",
      apiKey: "fixture",
      baseUrl: config.baseUrl,
      interfaceProvider: config.interfaceProvider,
    });
    expect(resolveReviewRequestSettings({ provider, config })).toMatchObject({
      temperature: 0,
      maxTokens: 1100,
      reasoning: { mode: "none" },
    });
  });
});
