import { Buffer } from "node:buffer";
import { INTERRUPTION_TEXT } from "../../../core/message/interruption.js";
import { SessionExportError } from "../errors.js";
import type {
  CollectedExport,
  ExportDependencies,
  ExportHeader,
  ExportMedia,
  ExportMessage,
  ExportPart,
} from "../types.js";
import { drawVisuals, formulaStyles, type Visual } from "./visuals.js";

/** `image` is the position in the page's image list; absent when not shown. */
export type ReaderMedia = ExportMedia & { readonly image?: number };

type WithReaderMedia<P> = P extends { readonly media?: unknown }
  ? Omit<P, "media"> & { readonly media?: readonly ReaderMedia[] }
  : P;
export type ReaderPart = WithReaderMedia<ExportPart> & {
  /** What an answer's Markdown shows as a picture. */
  readonly visuals?: readonly Visual[];
};

export interface ReaderMessage extends Omit<ExportMessage, "error" | "parts"> {
  readonly parts: readonly ReaderPart[];
  /** Assistant replies of one run share a number; the run ID stays out. */
  readonly segment?: number;
  /** One sentence on why the reply failed. */
  readonly failure?: string;
  /** One sentence on why the reply stopped early, without being a failure. */
  readonly note?: string;
}

export interface ReaderDocument {
  readonly header: ExportHeader;
  readonly messages: readonly ReaderMessage[];
}

export interface ReaderPage {
  readonly document: ReaderDocument;
  /** Base64 images, kept apart so they are not encoded twice. */
  readonly images: readonly string[];
  /** Styles the page needs only when it shows formulas. */
  readonly formulaStyles?: string;
}

/** Messages the agent runtime writes to the model; the UI never shows them. */
const INTERNAL_INPUTS = new Set<ExportMessage["runtimeInput"]>([
  "subagent-result",
  "subagent-status",
  "background-task-result",
]);

const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const STOPPED = "Stopped by you";

/** Sentences for errors whose stored text is missing or only meant for logs. */
const INTERRUPTION_SENTENCES: Record<keyof typeof INTERRUPTION_TEXT, string> = {
  MessageAbortedError: STOPPED,
  MessageContentFilterError: "Response incomplete: content was filtered.",
  MessageOutputLengthError: "Response incomplete: output limit reached.",
  MessageStreamInterruptedError:
    "Response interrupted. The text may be incomplete.",
};

function isInterruption(name: string): name is keyof typeof INTERRUPTION_TEXT {
  return Object.hasOwn(INTERRUPTION_SENTENCES, name);
}

/** Older versions stored some provider errors as "<status> <JSON body>". */
function providerMessage(text: string): string {
  const body = /^\d{3} (\{.*\})$/s.exec(text)?.[1];
  if (body === undefined) return text;
  try {
    const { error } = JSON.parse(body) as { error?: { message?: unknown } };
    return typeof error?.message === "string" ? error.message : text;
  } catch {
    return text;
  }
}

function errorSentence({
  name,
  message = "",
}: NonNullable<ExportMessage["error"]>): string {
  if (isInterruption(name)) return INTERRUPTION_SENTENCES[name];
  // Older versions stored a user's stop as an unknown error with this text.
  if (message === "Lifecycle aborted") return STOPPED;
  const text = message
    .replace(/\s*\(request[_ ]?id[:=][^)]*\)/gi, "")
    .replace(/,?\s*"request_?id"\s*:\s*"[^"]*"/gi, "")
    .replace(/\s*\[prompt-cache [^\]]*\]/g, "")
    .trim();
  return providerMessage(text) || "The request failed.";
}

function noticeSentence(text: string): string {
  const name = Object.keys(INTERRUPTION_TEXT)
    .filter(isInterruption)
    .find((key) => INTERRUPTION_TEXT[key] === text);
  return name
    ? INTERRUPTION_SENTENCES[name]
    : text.trim().replace(/^\[(.*)\]$/s, "$1");
}

function isNotice(part: ExportPart): boolean {
  return part.type === "text" && part.notice === "interruption";
}

/** An error already explains the interruption, so only one sentence remains. */
function explain({
  error,
  finish,
  parts,
}: ExportMessage): Pick<ReaderMessage, "failure" | "note"> {
  if (error) {
    const sentence = errorSentence(error);
    return sentence === STOPPED ? { note: sentence } : { failure: sentence };
  }
  const notice = parts.find(isNotice);
  if (notice?.type === "text") return { note: noticeSentence(notice.text) };
  // Older replies recorded a cut-off only as their finish reason.
  if (finish === "length")
    return { note: INTERRUPTION_SENTENCES.MessageOutputLengthError };
  if (finish === "content_filter" || finish === "content-filter")
    return { note: INTERRUPTION_SENTENCES.MessageContentFilterError };
  return {};
}

/** A failed attempt disappears once its retry has produced a message. */
function isSuperseded(
  messages: readonly ExportMessage[],
  index: number,
  runIds: CollectedExport["runIds"],
): boolean {
  const { error, id } = messages[index];
  const run = runIds.get(id);
  if (!error?.retried || run === undefined) return false;
  return messages
    .slice(index + 1)
    .some(
      (later) => later.role === "assistant" && runIds.get(later.id) === run,
    );
}

/** Decide what a person reading the page gets to see. */
export async function prepareReaderPage(
  { document, mediaRefs, runIds }: CollectedExport,
  {
    readImage,
    readLinkedImage,
  }: Pick<ExportDependencies, "readImage" | "readLinkedImage"> = {},
): Promise<ReaderPage> {
  const images: string[] = [];
  const addImage = (bytes: Uint8Array): number =>
    images.push(Buffer.from(bytes).toString("base64")) - 1;

  const embed = async (media: ExportMedia): Promise<ReaderMedia> => {
    const ref = mediaRefs.get(media);
    if (!ref || !readImage || !IMAGE_TYPES.has(media.mimeType)) return media;
    try {
      return { ...media, image: addImage(await readImage(ref)) };
    } catch {
      // A missing file, or one a forked session may not read, is only a gap.
      return media;
    }
  };

  type LinkedImage = { image: number; mimeType: string } | undefined;
  const linked = new Map<string, LinkedImage>();
  const linkImage = async (href: string): Promise<LinkedImage> => {
    if (!readLinkedImage) return undefined;
    if (!linked.has(href)) {
      const image = await readLinkedImage(href).then(
        ({ bytes, mimeType }) =>
          IMAGE_TYPES.has(mimeType)
            ? { image: addImage(bytes), mimeType }
            : undefined,
        // The page falls back to the image's description.
        () => undefined,
      );
      linked.set(href, image);
    }
    return linked.get(href);
  };

  const preparePart = async (part: ExportPart): Promise<ReaderPart> => {
    if (part.type === "reasoning" || !part.media) return part;
    const media: ReaderMedia[] = [];
    const pathLines = new Set<string>();
    for (const item of part.media) {
      media.push(await embed(item));
      const path = mediaRefs.get(item)?.path;
      if (path !== undefined) pathLines.add(`[Media: ${path}]`);
    }
    if (part.type !== "tool" || part.output === undefined)
      return { ...part, media };
    const { output, ...rest } = part;
    // The page shows or names each item, so a reader never needs its local path.
    const text = output
      .split("\n")
      .filter((line) => !pathLines.has(line))
      .join("\n");
    return { ...rest, ...(text === "" ? {} : { output: text }), media };
  };

  const visible = document.messages.filter(
    (message, index) =>
      !INTERNAL_INPUTS.has(message.runtimeInput) &&
      !isSuperseded(document.messages, index, runIds),
  );
  if (visible.length === 0)
    throw new SessionExportError("EMPTY_SESSION", "Nothing to export");

  const messages: ReaderMessage[] = [];
  let segment = 0;
  let previousRun: string | null | undefined = null;
  for (const message of visible) {
    const { error: _, parts, ...rest } = message;
    // A summary belongs to no run and must not split the one around it.
    const isReply =
      message.role === "assistant" && message.kind !== "compaction-summary";
    if (isReply) {
      const run = runIds.get(message.id);
      if (run !== previousRun) segment++;
      previousRun = run;
    }
    const prepared: ReaderPart[] = [];
    for (const part of parts) {
      if (isNotice(part)) continue;
      const ready = await preparePart(part);
      // Like the app, only answers draw; a prompt shows what was typed.
      const visuals =
        message.role === "assistant" && part.type === "text"
          ? await drawVisuals(part.text, { addImage, linkImage })
          : [];
      prepared.push(visuals.length > 0 ? { ...ready, visuals } : ready);
    }
    messages.push({
      ...rest,
      ...(isReply ? { segment } : {}),
      ...explain(message),
      parts: prepared,
    });
  }
  const { header } = document;
  const hasFormula = messages.some(({ parts }) =>
    parts.some(({ visuals }) => visuals?.some((visual) => "html" in visual)),
  );
  return {
    ...(hasFormula ? { formulaStyles: await formulaStyles() } : {}),
    document: {
      header: {
        ...header,
        stats: { ...header.stats, messageCount: messages.length },
      },
      messages,
    },
    images,
  };
}
