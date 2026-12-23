import { t } from "../../i18n/index.js";
import {
  PROMPT_IMAGE_MAX_BYTES,
  PROMPT_IMAGES_TOTAL_MAX_BYTES,
  type UiPromptImage,
} from "ohbaby-sdk";

/**
 * Draft prompt images: files the browser reads from its own disk and sends
 * inline as raw base64 (never a client path). They live in memory per draft
 * scope only; nothing here touches session or local storage.
 */

export const PROMPT_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export type PromptImageMimeType = (typeof PROMPT_IMAGE_TYPES)[number];
export const PROMPT_IMAGE_ACCEPT = PROMPT_IMAGE_TYPES.join(",");

/** Clipboard items and files can describe the same screenshot. Read one list. */
export function clipboardImages(data: DataTransfer): File[] {
  const images: File[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) images.push(file);
  }
  if (images.length) return images;
  return Array.from(data.files).filter((file) =>
    file.type.startsWith("image/"),
  );
}

export interface DraftImage extends UiPromptImage {
  readonly id: string;
  readonly size: number;
  /** A blob URL this module owns, or a data URL where blobs are unavailable. */
  readonly url: string;
}

/** The PNG, JPEG, WebP or GIF the bytes really are, whatever the file says. */
export function sniffImageType(
  bytes: Uint8Array,
): PromptImageMimeType | undefined {
  const at = (offset: number, values: readonly number[]): boolean =>
    values.every((value, index) => bytes[offset + index] === value);
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (at(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (at(0, [0x52, 0x49, 0x46, 0x46]) && at(8, [0x57, 0x45, 0x42, 0x50]))
    return "image/webp";
  return undefined;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk)
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  return btoa(binary);
}

function readBytes(file: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (): void => {
      resolve(new Uint8Array(reader.result as ArrayBuffer));
    };
    reader.onerror = (): void => {
      reject(reader.error ?? new Error(t("composer.readFile")));
    };
    reader.readAsArrayBuffer(file);
  });
}

function imageUrl(bytes: Uint8Array, mimeType: string, data: string): string {
  if (typeof URL.createObjectURL === "function")
    return URL.createObjectURL(
      new Blob([bytes as BlobPart], { type: mimeType }),
    );
  return `data:${mimeType};base64,${data}`;
}

export function releaseImages(images: readonly DraftImage[]): void {
  if (typeof URL.revokeObjectURL !== "function") return;
  for (const image of images)
    if (image.url.startsWith("blob:")) URL.revokeObjectURL(image.url);
}

function mebibytes(bytes: number): string {
  return `${String(bytes / 1024 / 1024)} MiB`;
}

/**
 * Reads picked or pasted files. Keeps each PNG, JPEG, WebP or GIF within the
 * SDK's per-image and total limits (counting `usedBytes` already attached);
 * each refused file gets one readable reason. The daemon sets any count limit.
 */
export async function readPromptImages(
  files: readonly File[],
  usedBytes: number,
): Promise<{
  readonly images: readonly DraftImage[];
  readonly errors: readonly string[];
}> {
  const images: DraftImage[] = [];
  const errors: string[] = [];
  let total = usedBytes;
  for (const file of files) {
    const name = file.name || "image";
    if (file.size > PROMPT_IMAGE_MAX_BYTES) {
      errors.push(
        t("composer.fileLimit", {
          name,
          size: mebibytes(PROMPT_IMAGE_MAX_BYTES),
        }),
      );
      continue;
    }
    if (total + file.size > PROMPT_IMAGES_TOTAL_MAX_BYTES) {
      errors.push(
        t("composer.totalLimit", {
          name,
          size: mebibytes(PROMPT_IMAGES_TOTAL_MAX_BYTES),
        }),
      );
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBytes(file);
    } catch {
      errors.push(t("composer.readImage", { name }));
      continue;
    }
    const mimeType = sniffImageType(bytes);
    if (!mimeType) {
      errors.push(t("composer.imageType", { name }));
      continue;
    }
    const data = bytesToBase64(bytes);
    total += file.size;
    images.push({
      id: globalThis.crypto.randomUUID(),
      name,
      mimeType,
      data,
      size: file.size,
      url: imageUrl(bytes, mimeType, data),
    });
  }
  return { images, errors };
}

/** What the prompt request carries for each image: name, type and bytes. */
export function promptImagePayload(
  images: readonly DraftImage[],
): readonly UiPromptImage[] {
  return images.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
}

/**
 * Stands in for a request's text when remembering its id across reloads:
 * text plus the images' local ids, never their bytes. A reloaded draft has
 * lost its images, so it never reuses the id of a send that had some.
 */
export function promptRequestFingerprint(
  text: string,
  images: readonly DraftImage[],
): string {
  return images.length === 0
    ? text
    : `${text}\u0000images:${images.map((image) => image.id).join(",")}`;
}

// ---------------------------------------------------------------------------
// Draft images, in memory and keyed by draft scope.

const listeners = new Set<() => void>();
const drafts = new Map<string, readonly DraftImage[]>();
const reading = new Set<string>();
const EMPTY: readonly DraftImage[] = [];

export function subscribeDraftImages(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function draftImages(scopeKey: string): readonly DraftImage[] {
  return drafts.get(scopeKey) ?? EMPTY;
}

export function isReadingDraftImages(scopeKey: string): boolean {
  return reading.has(scopeKey);
}

/** One picker or paste operation per draft owns the remaining image budget. */
export async function attachDraftImages(
  scopeKey: string,
  files: readonly File[],
): Promise<string | undefined> {
  if (reading.has(scopeKey) || !files.length) return undefined;
  reading.add(scopeKey);
  for (const listener of listeners) listener();
  try {
    const used = draftImages(scopeKey).reduce(
      (sum, image) => sum + image.size,
      0,
    );
    const result = await readPromptImages(files, used);
    if (result.images.length)
      setDraftImages(scopeKey, [...draftImages(scopeKey), ...result.images]);
    return result.errors[0];
  } finally {
    reading.delete(scopeKey);
    for (const listener of listeners) listener();
  }
}

/** Replaces a scope's draft images; it does not release dropped URLs. */
export function setDraftImages(
  scopeKey: string,
  images: readonly DraftImage[],
): void {
  if (images.length === 0) drafts.delete(scopeKey);
  else drafts.set(scopeKey, images);
  for (const listener of listeners) listener();
}

export function removeDraftImage(scopeKey: string, id: string): void {
  const current = draftImages(scopeKey);
  const removed = current.filter((image) => image.id === id);
  if (removed.length === 0) return;
  releaseImages(removed);
  setDraftImages(
    scopeKey,
    current.filter((image) => image.id !== id),
  );
}

/** Test support: forget every draft image. */
export function resetDraftImagesForTest(): void {
  for (const images of drafts.values()) releaseImages(images);
  drafts.clear();
  for (const listener of listeners) listener();
}
