import {
  UNKNOWN_MEDIA_CAPABILITIES,
  type InterfaceProviderKind,
  type LLMConfig,
  type MediaCapabilities,
} from "./types.js";

type MediaRoute = Pick<LLMConfig, "model" | "baseUrl" | "interfaceProvider">;

const OPENAI_VISION_MODELS = new Set([
  "gpt-6.1-terra",
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-5.2",
  "gpt-5.2-2025-12-11",
  "gpt-5",
  "gpt-5-mini",
  "gpt-5-nano",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  "gpt-4o",
  "gpt-4o-mini",
  "o3",
  "o4-mini",
]);

function builtinMediaCapabilitiesFor(config: MediaRoute): MediaCapabilities {
  const endpoint = normalizedEndpoint(config.baseUrl);
  if (
    endpoint === "https://api.openai.com/v1" &&
    config.interfaceProvider !== "anthropic"
  ) {
    const vision = OPENAI_VISION_MODELS.has(config.model);
    return {
      image: vision ? "supported" : "unknown",
      audio: vision ? "unsupported" : "unknown",
      video: "unsupported",
    };
  }
  if (
    config.interfaceProvider === "anthropic" &&
    (endpoint === "https://api.anthropic.com" ||
      endpoint === "https://api.anthropic.com/v1")
  ) {
    return { image: "unknown", audio: "unsupported", video: "unsupported" };
  }
  return UNKNOWN_MEDIA_CAPABILITIES;
}

export function mediaCapabilitiesFor(
  config: MediaRoute & Pick<LLMConfig, "provider" | "modelProfiles">,
): MediaCapabilities {
  const route = modelProfileRouteKey(config, config.provider);
  const profile = config.modelProfiles?.findLast(
    (profile) => modelProfileRouteKey(profile, config.provider) === route,
  )?.mediaCapabilities;
  const builtin = builtinMediaCapabilitiesFor(config);
  if (!profile) return builtin;
  const modality = (
    kind: keyof MediaCapabilities,
  ): MediaCapabilities[typeof kind] =>
    profile[kind] === "supported" || profile[kind] === "unsupported"
      ? profile[kind]
      : builtin[kind];
  return {
    image: modality("image"),
    audio: modality("audio"),
    video: modality("video"),
  };
}

/** Trailing route separators are equivalent; retain path/query/model case. */
export function normalizedEndpoint(value: string): string {
  return /[?#]/u.test(value) ? value : value.replace(/\/+$/u, "");
}

/** Missing route constraints identify legacy generic profiles, not the active route. */
export function modelProfileRouteKey(
  profile: {
    readonly provider?: string;
    readonly model: string;
    readonly baseUrl?: string;
    readonly interfaceProvider?: InterfaceProviderKind;
  },
  defaultProvider: string,
): string {
  return JSON.stringify([
    profile.provider ?? defaultProvider,
    profile.model,
    profile.interfaceProvider ?? null,
    profile.baseUrl === undefined ? null : normalizedEndpoint(profile.baseUrl),
  ]);
}

/**
 * Select the active route before the legacy registry folds identifiers and drops routes.
 * For budgeting, maxOutputTokens is the ordinary request preference.
 */
export function activeModelBudgetProfiles(
  config: Pick<
    import("./types.js").LLMConfig,
    | "provider"
    | "model"
    | "baseUrl"
    | "interfaceProvider"
    | "modelProfiles"
    | "maxTokens"
  >,
): readonly import("./types.js").ModelJsonModelProfile[] {
  const matching =
    config.modelProfiles?.filter(
      (profile) =>
        profile.model === config.model &&
        (profile.provider ?? config.provider) === config.provider &&
        (profile.interfaceProvider === undefined ||
          profile.interfaceProvider === config.interfaceProvider) &&
        (profile.baseUrl === undefined ||
          normalizedEndpoint(profile.baseUrl) ===
            normalizedEndpoint(config.baseUrl)),
    ) ?? [];
  matching.sort((a, b) => profileSpecificity(a) - profileSpecificity(b));
  const profile = matching.at(-1);
  // Profile routing selects window/capability metadata; output is the ordinary request preference.
  return profile === undefined
    ? []
    : [{ ...profile, maxOutputTokens: config.maxTokens }];
}

export function profileSpecificity(profile: {
  readonly provider?: string;
  readonly interfaceProvider?: InterfaceProviderKind;
  readonly baseUrl?: string;
}): number {
  return (
    Number(profile.provider !== undefined) +
    Number(profile.interfaceProvider !== undefined) +
    Number(profile.baseUrl !== undefined)
  );
}
