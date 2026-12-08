import fs from "node:fs/promises";
import sharp from "sharp";
import { expect, it } from "vitest";
import { prepareImage } from "./prepare-image.js";

it.each(["tiff", "avif"] as const)("converts %s to PNG", async (format) => {
  const source = await sharp({
    create: { width: 20, height: 10, channels: 3, background: "red" },
  })
    .toFormat(format)
    .toBuffer();
  const result = await prepareImage(source);
  expect(result.mimeType).toBe("image/png");
  expect(result.note).toBeUndefined();
  expect(await sharp(result.bytes).metadata()).toMatchObject({
    format: "png",
    width: 20,
    height: 10,
  });
});

it("reports first-frame extraction when converting a multi-page TIFF", async () => {
  const width = 20;
  const pageHeight = 10;
  const pixels = Buffer.concat([
    Buffer.alloc(width * pageHeight * 3, 80),
    Buffer.alloc(width * pageHeight * 3, 160),
  ]);
  const source = await sharp(pixels, {
    raw: { width, height: 2 * pageHeight, channels: 3, pageHeight },
  })
    .tiff({ compression: "none" })
    .toBuffer();
  expect((await sharp(source).metadata()).pages).toBe(2);
  const result = await prepareImage(source);
  expect(result.mimeType).toBe("image/png");
  expect(result.note).toContain("automatically extracted the first");
  const frame = await sharp(result.bytes).raw().toBuffer();
  expect(frame).toEqual(pixels.subarray(0, width * pageHeight * 3));
});

it.each(["jpeg", "png", "webp", "gif"] as const)(
  "preserves in-budget static %s bytes",
  async (format) => {
    const source = await sharp({
      create: { width: 20, height: 10, channels: 3, background: "red" },
    })
      .toFormat(format)
      .toBuffer();
    const result = await prepareImage(source);
    expect(result.bytes).toBe(source);
    expect(result.mimeType).toBe("image/" + format);
    expect(result.note).toBeUndefined();
  },
);

it.each([
  ["first-red.gif", [255, 0, 0]],
  ["first-red.webp", [255, 0, 0]],
  ["green-animation-with-red-poster.png", [0, 255, 0]],
] as const)(
  "returns the first animation frame from %s",
  async (name, color) => {
    const source = await fs.readFile(
      new URL("../../../../tests/fixtures/media/" + name, import.meta.url),
    );
    const result = await prepareImage(source);
    expect(result.mimeType).toBe("image/png");
    expect(result.note).toContain("automatically extracted the first");
    const output = await sharp(result.bytes).removeAlpha().raw().toBuffer();
    expect([...output.subarray(0, 3)]).toEqual(color);
  },
);

it("reports both dimensions only when an image is resized", async () => {
  const source = await sharp({
    create: { width: 81, height: 27, channels: 3, background: "blue" },
  })
    .png()
    .toBuffer();
  const result = await prepareImage(source, { maxEdge: 30 });
  expect(result.note).toBe("Resized from 81×27 to 30×10.");
  expect(await sharp(result.bytes).metadata()).toMatchObject({
    width: 30,
    height: 10,
  });
});
