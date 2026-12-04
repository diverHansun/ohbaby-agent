import { describe, expect, it } from "vitest";
import { parsePromptImages, PROMPT_IMAGE_MAX_BYTES } from "./prompt-images.js";

describe("prompt images", () => {
  const image = { name: "photo.png", mimeType: "image/png", data: "AQI=" };
  it("accepts only raw, whitelisted image attachments and strips extra fields", () => {
    expect(parsePromptImages(undefined)).toBeUndefined();
    expect(parsePromptImages([])).toBeUndefined();
    expect(parsePromptImages([{ ...image, path: "/private" }])).toEqual([
      image,
    ]);
    for (const invalid of [
      null,
      {},
      [{ ...image, name: " " }],
      [{ ...image, mimeType: "image/svg+xml" }],
      ...[
        "",
        "data:image/png;base64,AQI=",
        "%%%=",
        "A===",
        "====",
        "A==A",
        "AB",
      ].map((data) => [{ ...image, data }]),
    ])
      expect(() => parsePromptImages(invalid)).toThrow();
  });

  it("uses decoded byte lengths for individual and combined image limits", () => {
    const max = {
      ...image,
      data: Buffer.alloc(PROMPT_IMAGE_MAX_BYTES).toString("base64"),
    };
    expect(parsePromptImages([max, max])).toHaveLength(2);
    expect(() => parsePromptImages([max, max, image])).toThrow("20 MiB");
    expect(() =>
      parsePromptImages([{ ...max, data: max.data.slice(0, -2) + "AA" }]),
    ).toThrow("10 MiB");
  });
});
