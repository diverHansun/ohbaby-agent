import { t } from "../../i18n/index.js";
import { downloadBlob } from "./download-file.js";
import type { VisualOutline } from "./visual-file-page.js";

/**
 * A visual is a complete HTML file the model wrote. Whether a path counts as
 * one is up to Files; this only turns its text into something that runs. The
 * parsers and Three.js load on first use.
 */

/** Longer files only show as source. Counted before anything is added. */
export const VISUAL_FILE_LIMIT = 50_000;

export interface VisualFailure {
  readonly kind: "tooLong" | "invalid" | "three" | "loop" | "timeout" | "error";
  /** What the browser or parser said. */
  readonly detail?: string;
}

export class VisualFileError extends Error {
  constructor(readonly failure: VisualFailure) {
    super(failure.detail ?? failure.kind);
    this.name = "VisualFileError";
  }
}

/** The sentence to show for a failure. */
export function visualFailureText({
  kind,
  detail = "",
}: VisualFailure): string {
  if (kind === "loop") return t("shared.visualLoop");
  const reason = {
    tooLong: () => t("shared.visualTooLong"),
    invalid: () => t("shared.visualInvalid"),
    three: () => t("shared.visualThree"),
    timeout: () => t("shared.visualTimeout"),
    error: () => detail,
  }[kind]();
  return t("shared.visualFailed", { reason });
}

type PageBuilder = typeof import("./visual-file-page.js");

/** Checks the file, loads what it needs and hands both to `build`. */
async function withPage<T>(
  text: string,
  build: (page: PageBuilder, outline: VisualOutline, three?: string) => T,
): Promise<T> {
  if (text.length > VISUAL_FILE_LIMIT)
    throw new VisualFileError({ kind: "tooLong" });
  const page = await import("./visual-file-page.js");
  const outline = page.outlineVisual(text);
  if (!outline) throw new VisualFileError({ kind: "invalid" });
  let three: string | undefined;
  if (outline.three) {
    try {
      three = (await import("./visual-three.js")).loadThreeSource();
    } catch {
      throw new VisualFileError({ kind: "three" });
    }
  }
  return build(page, outline, three);
}

export interface PreparedVisual {
  /** For the `srcdoc` of an iframe with `sandbox="allow-scripts"`. */
  readonly html: string;
  readonly title?: string;
}

/** Throws a `VisualFileError`, or the parser's error for a broken script. */
export function prepareVisualFile(text: string): Promise<PreparedVisual> {
  return withPage(text, (page, { title, start }, three) => ({
    html: page.buildVisualPreview(text, start, three),
    ...(title === undefined ? {} : { title }),
  }));
}

/**
 * Saves one HTML file that runs offline. Pass the text of the preview that
 * succeeded, which may be older than the file on disk.
 */
export async function downloadVisual(
  text: string,
  filename: string,
): Promise<void> {
  const html = await withPage(text, (page, { title, start }, three) =>
    page.buildVisualFile(text, {
      start,
      three,
      title: title ?? filename,
      loopMessage: t("shared.visualLoop"),
    }),
  );
  downloadBlob(new Blob([html], { type: "text/html;charset=utf-8" }), filename);
}
