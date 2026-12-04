import type {
  MediaCapabilities,
  ModelMediaPart,
  ModelTextPart,
} from "ohbaby-llm";
import type {
  MessageWithParts,
  Part,
  SessionMediaRef,
} from "../message/types.js";
import { readSessionMedia } from "../../services/session-media.js";
import { isActivePart } from "./filters.js";

type Content = ModelMediaPart | ModelTextPart;
export type ResolvedMedia = ReadonlyMap<
  string,
  readonly (Content | undefined)[]
>;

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

/** Load each selected snapshot once for the assembled context, outside SQLite. */
export async function resolveHistoryMedia(
  history: readonly MessageWithParts[],
  sessionId: string,
  ownerFor: ((sessionId: string) => Promise<string>) | undefined,
  capabilities: MediaCapabilities | undefined,
  initiatingUserMessageId?: string,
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
  const loaded = new Map<string, Content>();
  const result = new Map<string, (Content | undefined)[]>();
  for (const { part, newInput } of parts) {
    const blocks: (Content | undefined)[] = [];
    for (const ref of partMedia(part)) {
      const [kind] = ref.mimeType.split("/", 1);
      if (
        !newInput &&
        (kind === "image" || kind === "audio" || kind === "video") &&
        capabilities?.[kind] === "unsupported"
      ) {
        blocks.push(undefined);
        continue;
      }
      let block = loaded.get(ref.path);
      if (!block) {
        try {
          block = mediaBlock(ref.mimeType, await readSessionMedia(ref, owner));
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
    if (blocks.some(Boolean)) result.set(part.id, blocks);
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
    if (!block) continue;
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
  return blocks;
}
