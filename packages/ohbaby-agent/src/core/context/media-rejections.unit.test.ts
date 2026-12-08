import { expect, it } from "vitest";
import { UNKNOWN_MEDIA_CAPABILITIES } from "ohbaby-llm";
import { createMediaRejectionStore } from "./media-rejections.js";

const route = {
  provider: "fixture",
  model: "fixture-model",
  protocol: "openai-responses",
  endpoint: "https://fixture.invalid/v1",
} as const;

it("applies learned rejections only to unknown modalities on the exact route", () => {
  const store = createMediaRejectionStore();
  store.record(route, "image");
  store.record(route, "audio");
  expect(
    store.effectiveCapabilities(
      { ...route, endpoint: route.endpoint + "/" },
      undefined,
    ),
  ).toEqual({
    image: "unsupported",
    audio: "unsupported",
    video: "unknown",
  });
  const declared = {
    image: "supported",
    audio: "unknown",
    video: "unsupported",
  } as const;
  expect(store.effectiveCapabilities(route, declared)).toEqual({
    image: "supported",
    audio: "unsupported",
    video: "unsupported",
  });
  expect(declared.audio).toBe("unknown");
  for (const different of [
    { ...route, endpoint: "https://other.invalid/v1" },
    { ...route, protocol: "anthropic" as const },
    { ...route, provider: "other" },
    { ...route, model: "other" },
    undefined,
  ]) {
    expect(
      store.effectiveCapabilities(different, UNKNOWN_MEDIA_CAPABILITIES),
    ).toBe(UNKNOWN_MEDIA_CAPABILITIES);
  }
});
