import { expect, it } from "vitest";
import { mediaCapabilitiesFor } from "./model-profile.js";
import { UNKNOWN_MEDIA_CAPABILITIES } from "./types.js";

const openai = {
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  interfaceProvider: "openai-responses",
  model: "gpt-6.1-terra",
  contextWindowTokens: 128_000,
} as const;

it.each(["gpt-6.1-terra", "gpt-6.2-sol", "gpt-4.1", "gpt-4o-mini"])(
  "supplies the verified vision capabilities of official OpenAI %s",
  (model) => {
    expect(mediaCapabilitiesFor({ ...openai, model })).toEqual({
      image: "supported",
      audio: "unsupported",
      video: "unsupported",
    });
  },
);

it("keeps unknown OpenAI models and Anthropic vision open to catalog detection", () => {
  expect(
    mediaCapabilitiesFor({ ...openai, model: "gpt-4o-audio-preview" }),
  ).toEqual({
    image: "unknown",
    audio: "unknown",
    video: "unsupported",
  });
  for (const baseUrl of [
    "https://api.anthropic.com",
    "https://api.anthropic.com/v1/",
  ]) {
    expect(
      mediaCapabilitiesFor({
        ...openai,
        baseUrl,
        interfaceProvider: "anthropic",
      }),
    ).toEqual({
      image: "unknown",
      audio: "unsupported",
      video: "unsupported",
    });
  }
});

it("does not infer capabilities on gateways, other paths or mismatched interfaces", () => {
  for (const baseUrl of [
    "https://gateway.invalid/v1",
    "https://api.openai.com/v1/other",
    "https://api.openai.com/v1?proxy=1",
    "https://api.anthropic.com",
  ]) {
    expect(mediaCapabilitiesFor({ ...openai, baseUrl })).toEqual(
      UNKNOWN_MEDIA_CAPABILITIES,
    );
  }
  expect(
    mediaCapabilitiesFor({ ...openai, interfaceProvider: "anthropic" }),
  ).toEqual(UNKNOWN_MEDIA_CAPABILITIES);
});

it("overrides each builtin only with the last exact matching profile's known values", () => {
  expect(
    mediaCapabilitiesFor({
      ...openai,
      modelProfiles: [
        {
          ...openai,
          baseUrl: "https://gateway.invalid/v1",
          mediaCapabilities: {
            image: "unsupported",
            audio: "supported",
            video: "supported",
          },
        },
        {
          ...openai,
          mediaCapabilities: {
            image: "supported",
            audio: "unsupported",
            video: "supported",
          },
        },
        {
          ...openai,
          baseUrl: openai.baseUrl + "/",
          mediaCapabilities: {
            image: "unsupported",
            audio: "supported",
            video: "unknown",
          },
        },
        {
          model: openai.model,
          contextWindowTokens: 128_000,
          mediaCapabilities: {
            image: "supported",
            audio: "unsupported",
            video: "supported",
          },
        },
      ],
    }),
  ).toEqual({ image: "unsupported", audio: "supported", video: "unsupported" });
});
