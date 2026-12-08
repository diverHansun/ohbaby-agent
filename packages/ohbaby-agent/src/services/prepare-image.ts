import { createRequire } from "node:module";
import type { InterfaceProviderKind } from "ohbaby-llm";
import type { APNG } from "apng-js";
import { SESSION_IMAGE_FILE_MAX_BYTES } from "./session-storage.js";

interface ImageLimits {
  readonly maxBytes?: number;
  readonly maxEdge?: number;
}

export function imageLimitsFor(protocol?: InterfaceProviderKind): ImageLimits {
  // The Messages API's per-image limit counts the base64 representation.
  return protocol === "anthropic" ? { maxEdge: 8000, maxBytes: 7_500_000 } : {};
}

interface PreparedImage {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly note?: string;
}

const mimeTypes: Record<string, string | undefined> = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

// libvips reads a PNG's default image. In an APNG this can be a poster
// excluded from the animation. Decode the first actual frame on its canvas.
async function firstApngFrame(bytes: Buffer): Promise<Buffer | undefined> {
  const { default: parse, isNotAPNG } = createRequire(import.meta.url)(
    "apng-js",
  ) as {
    default: (buffer: ArrayBuffer) => APNG | Error;
    isNotAPNG: (error: Error) => boolean;
  };
  const animation = parse(Uint8Array.from(bytes).buffer);
  if (animation instanceof Error) {
    if (isNotAPNG(animation)) return;
    throw animation;
  }
  const first = animation.frames.at(0);
  if (!first?.imageData)
    throw new Error("The animated PNG contains no readable first frame.");
  const frame = Buffer.from(await first.imageData.arrayBuffer());
  if (first.width === animation.width && first.height === animation.height)
    return frame;
  const { default: sharp } = await import("sharp");
  return sharp(frame)
    .extend({
      top: first.top,
      left: first.left,
      right: animation.width - first.left - first.width,
      bottom: animation.height - first.top - first.height,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();
}

export async function prepareImage(
  bytes: Buffer,
  limits: ImageLimits = {},
): Promise<PreparedImage> {
  const { default: sharp } = await import("sharp");
  const metadata = await sharp(bytes).metadata();
  // libvips reports AVIF as HEIF with AV1 compression. Do not accept HEIC.
  const convertToPng =
    metadata.format === "tiff" ||
    (metadata.format === "heif" && metadata.compression === "av1");
  const mimeType = convertToPng ? "image/png" : mimeTypes[metadata.format];
  if (!mimeType)
    throw new Error(
      "Supported image formats are PNG, JPEG, WebP, GIF, TIFF and AVIF.",
    );
  const pngFrame =
    metadata.format === "png" ? await firstApngFrame(bytes) : undefined;
  const animated = pngFrame !== undefined || (metadata.pages ?? 1) > 1;
  const { width, height } = metadata.autoOrient;
  const maxBytes = limits.maxBytes ?? SESSION_IMAGE_FILE_MAX_BYTES;
  const originalEdge = Math.max(width, height);
  let edge = Math.min(originalEdge, limits.maxEdge ?? originalEdge);
  const encodePng = animated || convertToPng;
  if (!encodePng && bytes.length <= maxBytes && originalEdge === edge) {
    await sharp(bytes).stats();
    return { bytes, mimeType };
  }

  const source = pngFrame ?? bytes;
  const outputType = encodePng ? "image/png" : mimeType;
  for (;;) {
    const resized = sharp(source, { page: 0, pages: 1 }).autoOrient().resize({
      width: edge,
      height: edge,
      fit: "inside",
      withoutEnlargement: true,
    });
    const encoded = await (encodePng ? resized.png() : resized).toBuffer({
      resolveWithObject: true,
    });
    if (encoded.data.length <= maxBytes) {
      const notes = [];
      if (animated && !convertToPng)
        notes.push(
          "The system automatically extracted the first animation frame as a PNG.",
        );
      if (encoded.info.width !== width || encoded.info.height !== height)
        notes.push(
          `Resized from ${String(width)}×${String(height)} to ${String(encoded.info.width)}×${String(encoded.info.height)}.`,
        );
      return {
        bytes: encoded.data,
        mimeType: outputType,
        note: notes.join(" ") || undefined,
      };
    }
    if (edge === 1) throw new Error("Image exceeds the request size limit.");
    edge = Math.max(
      1,
      Math.floor(
        edge * Math.min(0.8, Math.sqrt(maxBytes / encoded.data.length)),
      ),
    );
  }
}
