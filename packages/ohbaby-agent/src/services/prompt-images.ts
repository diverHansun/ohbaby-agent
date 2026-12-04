import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { InterfaceProviderKind } from "ohbaby-llm";
import type { UiMessagePart, UiPromptImage } from "ohbaby-sdk";
import type { SessionMediaRef } from "../core/message/types.js";
import { ensureSessionStorage } from "../paths/session-storage.js";
import type { UserTextPartInput } from "../skill/slash-expansion.js";
import { imageLimitsFor, prepareImage } from "./prepare-image.js";
import { writeSessionMedia } from "./session-media.js";

export interface PromptImageRef extends SessionMediaRef {
  readonly name: string;
  readonly sourceDigest: string;
  readonly note?: string;
}

/** Compare the original submission even when decoding the first frame changes its bytes. */
export function promptImageDigest(image: UiPromptImage): string {
  return createHash("sha256")
    .update(JSON.stringify([image.name, image.mimeType]))
    .update(image.data, "ascii")
    .digest("hex");
}

export function samePromptImages(
  stored: readonly PromptImageRef[] | undefined,
  digests: readonly string[] | undefined,
): boolean {
  return (
    (stored?.length ?? 0) === (digests?.length ?? 0) &&
    (stored ?? []).every((ref, i) => ref.sourceDigest === digests?.[i])
  );
}

export async function discardPromptImages(
  refs: readonly PromptImageRef[],
): Promise<void> {
  await Promise.all(refs.map((ref) => rm(ref.path, { force: true })));
}

export async function savePromptImages(
  owner: string,
  images: readonly UiPromptImage[],
  protocol?: InterfaceProviderKind,
): Promise<PromptImageRef[]> {
  const directory = await ensureSessionStorage(owner);
  const refs: PromptImageRef[] = [];
  try {
    for (const image of images) {
      const prepared = await prepareImage(
        Buffer.from(image.data, "base64"),
        imageLimitsFor(protocol),
      );
      const snapshot = await writeSessionMedia(
        {
          trustedRoots: () => [{ kind: "session-storage", path: directory }],
        },
        prepared.bytes,
        prepared.mimeType,
      );
      refs.push({
        ...snapshot,
        name: image.name,
        sourceDigest: promptImageDigest(image),
        note: prepared.note,
      });
    }
    return refs;
  } catch (error) {
    await discardPromptImages(refs);
    throw error;
  }
}

export function attachPromptImages(
  text: string,
  parts?: readonly UserTextPartInput[],
  images?: readonly PromptImageRef[],
): readonly UserTextPartInput[] | undefined {
  if (!images?.length) return parts;
  const expanded = parts?.length
    ? [...parts]
    : [{ type: "text" as const, text }];
  const last = expanded.length - 1;
  const part = expanded[last];
  const notes = images.flatMap((image, index) =>
    image.note ? [`Image ${String(index + 1)}: ${image.note}`] : [],
  );
  expanded[last] = {
    ...part,
    media: images,
    ...(notes.length && {
      text: [part.text, ...notes].filter(Boolean).join("\n"),
      metadata: { displayText: part.text, ...part.metadata },
    }),
  };
  return expanded;
}

export function uiPromptImageParts(
  media?: readonly SessionMediaRef[],
): UiMessagePart[] {
  return (media ?? []).flatMap((ref) =>
    ref.name && ref.mimeType.startsWith("image/")
      ? [
          {
            type: "image" as const,
            name: ref.name,
            mimeType: ref.mimeType,
            imageId: path.basename(ref.path),
          },
        ]
      : [],
  );
}
