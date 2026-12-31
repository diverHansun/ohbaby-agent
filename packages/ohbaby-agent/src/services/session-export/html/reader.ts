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

/** `image` is the position in the page's image list; absent when not shown. */
export type ReaderMedia = ExportMedia & { readonly image?: number };

type WithReaderMedia<P> = P extends { readonly media?: unknown }
  ? Omit<P, "media"> & { readonly media?: readonly ReaderMedia[] }
  : P;
export type ReaderPart = WithReaderMedia<ExportPart>;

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

function errorSentence({
  name,
  message = "",
}: NonNullable<ExportMessage["error"]>): string {
  if (isInterruption(name)) return INTERRUPTION_SENTENCES[name];
  // Older versions stored a user's stop as an unknown error with this text.
  if (message === "Lifecycle aborted") return STOPPED;
  return (
    message
      .replace(/\s*\(request[_ ]?id[:=][^)]*\)/gi, "")
      .replace(/\s*\[prompt-cache [^\]]*\]/g, "")
      .trim() || "The request failed."
  );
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
  readImage: ExportDependencies["readImage"],
): Promise<ReaderPage> {
  const images: string[] = [];

  const embed = async (media: ExportMedia): Promise<ReaderMedia> => {
    const ref = mediaRefs.get(media);
    if (!ref || !readImage || !IMAGE_TYPES.has(media.mimeType)) return media;
    try {
      const bytes = await readImage(ref);
      return {
        ...media,
        image: images.push(Buffer.from(bytes).toString("base64")) - 1,
      };
    } catch {
      // A missing file, or one a forked session may not read, is only a gap.
      return media;
    }
  };

  const preparePart = async (part: ExportPart): Promise<ReaderPart> => {
    if (part.type === "reasoning" || !part.media) return part;
    const media: ReaderMedia[] = [];
    const embeddedLines = new Set<string>();
    for (const item of part.media) {
      const prepared = await embed(item);
      media.push(prepared);
      const path = mediaRefs.get(item)?.path;
      if (prepared.image !== undefined && path !== undefined)
        embeddedLines.add(`[Media: ${path}]`);
    }
    if (part.type !== "tool" || part.output === undefined)
      return { ...part, media };
    const { output, ...rest } = part;
    // The local path means nothing to a reader who can see the image.
    const text = output
      .split("\n")
      .filter((line) => !embeddedLines.has(line))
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
    for (const part of parts)
      if (!isNotice(part)) prepared.push(await preparePart(part));
    messages.push({
      ...rest,
      ...(isReply ? { segment } : {}),
      ...explain(message),
      parts: prepared,
    });
  }
  const { header } = document;
  return {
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
