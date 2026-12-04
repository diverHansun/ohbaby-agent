/** A local image submitted with a prompt. Data is raw, padded base64. */
export interface UiPromptImage {
  readonly name: string;
  readonly mimeType: string;
  readonly data: string;
}

export const PROMPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const PROMPT_IMAGES_TOTAL_MAX_BYTES = 20 * 1024 * 1024;

function reject(message: string): never {
  throw Object.assign(new Error(message), {
    code: "PROMPT_SUBMISSION_REJECTED",
  });
}

/** Validate the transport before decoding or writing any files. */
export function parsePromptImages(
  value: unknown,
): readonly UiPromptImage[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) reject("images must be an array");
  if (!value.length) return undefined;
  let total = 0;
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object") reject("Invalid prompt image");
    const { name, mimeType, data } = item as Partial<UiPromptImage>;
    if (typeof name !== "string" || !name.trim())
      reject("Image name is required");
    if (
      typeof mimeType !== "string" ||
      !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType)
    )
      reject("Expected a PNG, JPEG, GIF or WebP image");
    if (typeof data !== "string" || !data.length || data.length % 4)
      reject("Invalid base64 image data");
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const bytes = (data.length / 4) * 3 - padding;
    if (bytes > PROMPT_IMAGE_MAX_BYTES)
      reject("Each image must be 10 MiB or smaller");
    total += bytes;
    if (total > PROMPT_IMAGES_TOTAL_MAX_BYTES)
      reject("Images must total 20 MiB or less");
    if (/[^A-Za-z0-9+/]/u.test(data.slice(0, data.length - padding)))
      reject("Invalid base64 image data");
    return { name, mimeType, data };
  });
}
