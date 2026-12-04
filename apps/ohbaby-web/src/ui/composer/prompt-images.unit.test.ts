// @vitest-environment jsdom
import {
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGES_TOTAL_MAX_BYTES,
} from "ohbaby-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  bytesToBase64,
  draftImages,
  promptImagePayload,
  promptRequestFingerprint,
  readPromptImages,
  removeDraftImage,
  resetDraftImagesForTest,
  setDraftImages,
  sniffImageType,
} from "./prompt-images.js";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];

function file(bytes: readonly number[], name: string, type = ""): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

/** A file that reports a size without allocating it. */
function sized(name: string, size: number): File {
  const f = file(PNG, name, "image/png");
  Object.defineProperty(f, "size", { value: size });
  return f;
}

afterEach(() => {
  resetDraftImagesForTest();
});

describe("prompt images", () => {
  it("sniffs PNG, JPEG, GIF and WebP from their bytes", () => {
    expect(sniffImageType(new Uint8Array(PNG))).toBe("image/png");
    expect(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(sniffImageType(new TextEncoder().encode("GIF89a"))).toBe(
      "image/gif",
    );
    expect(
      sniffImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")),
    ).toBe("image/webp");
    expect(sniffImageType(new TextEncoder().encode("<svg/>"))).toBeUndefined();
  });

  it("encodes raw padded base64 without a data: prefix", () => {
    expect(bytesToBase64(new Uint8Array([1, 2, 3, 4]))).toBe("AQIDBA==");
    const big = new Uint8Array(100_000).fill(7);
    expect(atob(bytesToBase64(big)).length).toBe(big.length);
  });

  it("reads the browser's bytes and refuses non-images and oversize files", async () => {
    const { images, errors } = await readPromptImages(
      [
        file(PNG, "shot.png", "image/png"),
        // The type comes from the bytes, not the name.
        file(PNG, "renamed.jpg", "image/jpeg"),
        file([0x3c, 0x73, 0x76, 0x67], "x.svg", "image/svg+xml"),
        sized("huge.png", PROMPT_IMAGE_MAX_BYTES + 1),
      ],
      0,
    );
    expect(images.map((image) => [image.name, image.mimeType])).toEqual([
      ["shot.png", "image/png"],
      ["renamed.jpg", "image/png"],
    ]);
    expect(images[0].data).toBe(bytesToBase64(new Uint8Array(PNG)));
    expect(images[0].url).toMatch(/^(blob:|data:image\/png;base64,)/u);
    expect(errors).toEqual([
      "x.svg isn't a PNG, JPEG, WebP or GIF image.",
      "huge.png is larger than 10 MiB.",
    ]);
    expect(promptImagePayload(images)[0]).toEqual({
      name: "shot.png",
      mimeType: "image/png",
      data: images[0].data,
    });
  });

  it("keeps the message under the SDK total, counting attached images", async () => {
    const { images, errors } = await readPromptImages(
      [sized("a.png", 9 * 1024 * 1024), sized("b.png", 2 * 1024 * 1024)],
      PROMPT_IMAGES_TOTAL_MAX_BYTES - 10 * 1024 * 1024,
    );
    expect(images.map((image) => image.name)).toEqual(["a.png"]);
    expect(errors[0]).toContain("b.png would take this message's images past");
  });

  it("keeps draft images per scope, in memory only", async () => {
    const { images } = await readPromptImages(
      [file(PNG, "a.png"), file(PNG, "b.png")],
      0,
    );
    setDraftImages("scope-a", images);
    expect(draftImages("scope-b")).toEqual([]);
    removeDraftImage("scope-a", images[0].id);
    expect(draftImages("scope-a").map((image) => image.name)).toEqual([
      "b.png",
    ]);
    const stored = JSON.stringify([sessionStorage, localStorage]);
    expect(stored).not.toContain(images[1].data);
  });

  it("fingerprints a request by image ids, never bytes", async () => {
    const { images } = await readPromptImages([file(PNG, "a.png")], 0);
    expect(promptRequestFingerprint("hi", [])).toBe("hi");
    const fingerprint = promptRequestFingerprint("hi", images);
    expect(fingerprint).toContain(images[0].id);
    expect(fingerprint).not.toContain(images[0].data);
  });
});
