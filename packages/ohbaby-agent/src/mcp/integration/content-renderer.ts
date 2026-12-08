import type { ToolExecutionContext } from "../../core/tool-scheduler/types.js";
import { imageLimitsFor, prepareImage } from "../../services/prepare-image.js";
import {
  writeSessionMedia,
  type SessionMediaRef,
} from "../../services/session-media.js";
import { writeToolBinaryOutput } from "../../services/session-storage.js";
import { sanitizeToolText } from "../../utils/truncate.js";
import type { McpContentBlock, McpResourceReadContent } from "../types.js";

const BLOCK_BYTES = 10 * 1024 * 1024;
const RESPONSE_BYTES = 32 * 1024 * 1024;

export interface RenderedMcpBlock {
  readonly text: string;
  /** Only actual text content participates in structuredContent deduplication. */
  readonly contentText?: string;
  readonly media?: SessionMediaRef;
  readonly binary?: { readonly bytes: Buffer; readonly mime: string };
}

function mediaNotice(kind: string): RenderedMcpBlock {
  return {
    text:
      kind === "image"
        ? "[Image omitted: this agent cannot view images.]"
        : "[Audio omitted: this agent cannot play audio.]",
  };
}

export function displayResourceUri(uri: string): string {
  return /^data:/iu.test(uri) ? "inline resource" : sanitizeToolText(uri);
}

function asText(content: string, heading?: string): RenderedMcpBlock {
  const contentText = sanitizeToolText(content);
  return {
    contentText,
    text: heading
      ? [heading, contentText].filter(Boolean).join("\n")
      : contentText,
  };
}

// The SDK accepts ASCII whitespace and unpadded base64 (like atob).
function base64Bytes(encoded: string): number | undefined {
  let chars = 0;
  let padding = 0;
  for (let i = 0; i < encoded.length; i++) {
    const code = encoded.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13)
      continue;
    if (code === 61) {
      if (++padding > 2) return undefined;
    } else {
      if (
        padding ||
        !(
          (code >= 65 && code <= 90) ||
          (code >= 97 && code <= 122) ||
          (code >= 48 && code <= 57) ||
          code === 43 ||
          code === 47
        )
      )
        return undefined;
      chars++;
    }
  }
  if ((padding && (chars + padding) % 4 !== 0) || chars % 4 === 1)
    return undefined;
  return Math.floor((chars * 3) / 4);
}

function isTextMime(mime: string): boolean {
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml")
  );
}

/** One renderer owns the decoded-byte allowance of one complete MCP response. */
export class McpContentRenderer {
  private remaining = RESPONSE_BYTES;

  constructor(private readonly sessionMedia = false) {}

  resource(
    resource: McpResourceReadContent,
    withHeading = false,
  ): RenderedMcpBlock {
    const heading = `[Resource: ${displayResourceUri(resource.uri)}]`;
    if (resource.text !== undefined)
      return asText(resource.text, withHeading ? heading : undefined);
    const mime = resource.mimeType?.split(";", 1)[0].trim().toLowerCase() ?? "";
    if (!this.sessionMedia && mime.startsWith("image/"))
      return mediaNotice("image");
    if (!this.sessionMedia && mime.startsWith("audio/"))
      return mediaNotice("audio");
    if (resource.blob === undefined) return { text: heading };
    return this.binary(resource.blob, mime, withHeading ? heading : undefined);
  }

  private binary(
    encoded: string,
    mime: string,
    heading?: string,
  ): RenderedMcpBlock {
    const size = base64Bytes(encoded);
    if (size === undefined)
      return { text: "[Resource omitted: invalid base64.]" };
    if (size > BLOCK_BYTES)
      return { text: "[Resource omitted: exceeds 10 MiB block limit.]" };
    if (size > this.remaining)
      return { text: "[Resource omitted: exceeds 32 MiB response limit.]" };
    this.remaining -= size;
    const bytes = Buffer.from(encoded, "base64");
    if (isTextMime(mime)) return asText(bytes.toString("utf8"), heading);
    return {
      text: this.sessionMedia
        ? (heading ?? "")
        : "[Binary resource could not be saved.]",
      binary: { bytes, mime },
    };
  }

  block(block: McpContentBlock): RenderedMcpBlock {
    switch (block.type) {
      case "text":
        return asText(block.text);
      case "image":
      case "audio": {
        if (!this.sessionMedia) return mediaNotice(block.type);
        const mime = block.mimeType.split(";", 1)[0].trim().toLowerCase();
        if (!mime.startsWith(`${block.type}/`))
          return {
            text: "[Media omitted: MIME type does not match the content block.]",
          };
        return this.binary(block.data, mime);
      }
      case "resource":
        return this.resource(block.resource, true);
      case "resource_link":
        return {
          text: sanitizeToolText(
            [
              `[Resource: ${displayResourceUri(block.uri)}]`,
              block.name,
              block.description,
              block.mimeType,
            ]
              .filter(Boolean)
              .join("\n"),
          ),
        };
    }
  }
}

export async function persistMcpBinaries(
  blocks: readonly RenderedMcpBlock[],
  context: ToolExecutionContext,
): Promise<readonly RenderedMcpBlock[]> {
  const { environment, mediaCapabilities, mediaProtocol } = context;
  const result: RenderedMcpBlock[] = [];
  for (const block of blocks) {
    if (!block.binary) {
      result.push(block);
      continue;
    }
    const { bytes, mime } = block.binary;
    const [kind, subtype] = mime.split("/", 2);
    if (
      environment &&
      subtype &&
      (kind === "image" || kind === "audio" || kind === "video")
    ) {
      let prepared: Awaited<ReturnType<typeof prepareImage>> = {
        bytes,
        mimeType: mime,
      };
      if (kind === "image") {
        try {
          prepared = await prepareImage(bytes, imageLimitsFor(mediaProtocol));
        } catch (error) {
          const file = await writeToolBinaryOutput(environment, bytes, mime);
          const reason = sanitizeToolText(
            error instanceof Error ? error.message : String(error),
          )
            .split(/\r?\n/u, 1)[0]
            .slice(0, 200);
          result.push({
            text: [
              block.text,
              `[Image not sent: ${reason}]`,
              file
                ? `[Binary resource saved: ${file}]`
                : "[Binary resource could not be saved.]",
            ]
              .filter(Boolean)
              .join("\n"),
          });
          continue;
        }
      }
      try {
        const media = await writeSessionMedia(
          environment,
          prepared.bytes,
          prepared.mimeType,
        );
        const omitted =
          mediaCapabilities?.[kind] === "unsupported"
            ? `Saved; not sent to the active model for this call (${kind} input unsupported).`
            : undefined;
        const text = [
          block.text,
          `[Media: ${media.path}]`,
          prepared.note,
          omitted,
        ]
          .filter(Boolean)
          .join("\n");
        result.push({ text, media });
      } catch {
        result.push({
          text: "[Media omitted: could not save the media.]",
        });
      }
    } else {
      const file = await writeToolBinaryOutput(environment, bytes, mime);
      result.push({
        text: file
          ? `[Binary resource saved: ${file}]`
          : "[Binary resource could not be saved.]",
      });
    }
  }
  return result;
}

/** Offsets point into the exact joined tool text, even for a mixed MCP result. */
export function joinedMcpContent(
  blocks: readonly RenderedMcpBlock[],
  keepEmpty = false,
): { output: string; media?: SessionMediaRef[] } {
  const text: string[] = [];
  const media: SessionMediaRef[] = [];
  let length = 0;
  for (const block of blocks) {
    if (block.text || keepEmpty) {
      if (text.length) length++;
      text.push(block.text);
      length += block.text.length;
    }
    if (block.media) media.push({ ...block.media, afterText: length });
  }
  return { output: text.join("\n"), ...(media.length && { media }) };
}
