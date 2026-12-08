import type {
  InterfaceProviderKind,
  MediaCapabilities,
  ModelMediaPart,
  ModelTextPart,
} from "ohbaby-llm";
import type {
  MessageWithParts,
  Part,
  SessionMediaRef,
} from "../message/types.js";
import { imageLimitsFor, prepareImage } from "../../services/prepare-image.js";
import { readSessionMedia } from "../../services/session-media.js";
import { isActivePart } from "./filters.js";

type Content = ModelMediaPart | ModelTextPart;
export type ResolvedMedia = ReadonlyMap<string, readonly Content[]>;

export function partMedia(part: Part): readonly SessionMediaRef[] {
  if (part.type === "text" && !part.ignored) return part.media ?? [];
  if (
    part.type === "tool" &&
    (part.state.status === "completed" || part.state.status === "error")
  )
    return part.state.media ?? [];
  return [];
}

function mediaBlock(mime: string, bytes: Buffer): ModelMediaPart {
  const data = bytes.toString("base64");
  const url = `data:${mime};base64,${data}`;
  if (mime.startsWith("image/"))
    return { type: "image_url", image_url: { url } };
  if (mime.startsWith("video/"))
    return { type: "video_url", video_url: { url } };
  const format = ["audio/mpeg", "audio/mp3"].includes(mime)
    ? "mp3"
    : ["audio/wav", "audio/x-wav", "audio/wave"].includes(mime)
      ? "wav"
      : undefined;
  if (!format) throw new Error(`Unsupported model audio encoding: ${mime}`);
  return { type: "input_audio", input_audio: { format, data } };
}

function exceedsImageLimits(
  bytes: Buffer,
  mimeType: string,
  limits: ReturnType<typeof imageLimitsFor>,
): boolean {
  if (limits.maxBytes !== undefined && bytes.length > limits.maxBytes)
    return true;
  // PNG stores both edges in its fixed header. Don't decode ordinary replays.
  return (
    limits.maxEdge !== undefined &&
    mimeType === "image/png" &&
    bytes.length >= 24 &&
    bytes.toString("ascii", 12, 16) === "IHDR" &&
    Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) > limits.maxEdge
  );
}

/** Load each selected snapshot once for the assembled context, outside SQLite. */
export async function resolveHistoryMedia(
  history: readonly MessageWithParts[],
  sessionId: string,
  ownerFor: ((sessionId: string) => Promise<string>) | undefined,
  capabilities: MediaCapabilities | undefined,
  initiatingUserMessageId?: string,
  mediaProtocol?: InterfaceProviderKind,
): Promise<ResolvedMedia | undefined> {
  const parts = history.flatMap((message) =>
    message.parts
      .filter(isActivePart)
      .filter((part) => partMedia(part).length)
      .map((part) => ({
        part,
        newInput: message.info.id === initiatingUserMessageId,
      })),
  );
  if (!parts.length) return undefined;
  const owner = ownerFor ? await ownerFor(sessionId) : sessionId;
  const limits = imageLimitsFor(mediaProtocol);
  const loaded = new Map<string, Content>();
  const result = new Map<string, Content[]>();
  for (const { part, newInput } of parts) {
    const blocks: Content[] = [];
    for (const ref of partMedia(part)) {
      const [kind] = ref.mimeType.split("/", 1);
      if (
        !newInput &&
        (kind === "image" || kind === "audio" || kind === "video") &&
        capabilities?.[kind] === "unsupported"
      ) {
        const snapshot = part.type === "text" ? ` ${ref.path}` : "";
        blocks.push({
          type: "text",
          text: `[Saved media${snapshot} omitted: the current model does not support ${kind} input.]`,
        });
        continue;
      }
      let block = loaded.get(ref.path);
      if (!block) {
        try {
          const bytes = await readSessionMedia(ref, owner);
          if (
            kind === "image" &&
            exceedsImageLimits(bytes, ref.mimeType, limits)
          ) {
            const prepared = await prepareImage(bytes, limits);
            block = mediaBlock(prepared.mimeType, prepared.bytes);
          } else {
            block = mediaBlock(ref.mimeType, bytes);
          }
        } catch (error) {
          block = {
            type: "text",
            text: `Cannot replay media snapshot ${ref.path}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        loaded.set(ref.path, block);
      }
      blocks.push(block);
    }
    result.set(part.id, blocks);
  }
  return result;
}

/** Split already guarded text at the media positions, preserving the ordinary string for old messages. */
export function contentWithMedia(
  text: string,
  part: Part,
  resolved: ResolvedMedia | undefined,
): string | Content[] {
  const media = resolved?.get(part.id);
  if (!media) return text;
  const blocks: Content[] = [];
  let offset = 0;
  for (const [index, ref] of partMedia(part).entries()) {
    const block = media[index];
    const end = Math.min(
      text.length,
      Math.max(offset, ref.afterText ?? text.length),
    );
    if (end > offset)
      blocks.push({ type: "text", text: text.slice(offset, end) });
    blocks.push(block);
    offset = end;
  }
  if (!blocks.length) return text;
  if (offset < text.length)
    blocks.push({ type: "text", text: text.slice(offset) });
  return collapseTextContent(blocks);
}

export function collapseTextContent(blocks: Content[]): string | Content[] {
  return blocks.every((block) => block.type === "text")
    ? blocks
        .map((block) => block.text)
        .reduce(
          (text, fragment) =>
            !text || text.endsWith("\n") || fragment.startsWith("\n")
              ? text + fragment
              : `${text}\n${fragment}`,
          "",
        )
    : blocks;
}
