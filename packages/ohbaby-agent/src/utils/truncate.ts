import { toUSVString } from "node:util";

const DEFAULT_TOKEN_LIMIT = 20_000;
const CHARS_PER_TOKEN = 4;
const TRUNCATION_GUIDANCE = "... [results truncated]";
export const TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

export function sanitizeToolText(text: string): string {
  // Keep tab, LF and CR. Files and shell logs retain their original contents.
  return toUSVString(text).replace(
    // eslint-disable-next-line no-control-regex
    /[\x00-\x08\x0b\x0c\x0e-\x1f\uFFF9-\uFFFB]/gu,
    "",
  );
}

function sliceEdge(
  text: string,
  maxUnits: number,
  maxBytes: number,
  tail: boolean,
): string {
  const units = Math.max(
    0,
    Math.floor(Math.min(maxUnits, maxBytes, text.length)),
  );
  let start = tail ? text.length - units : 0;
  let end = tail ? text.length : units;
  // Only discard a boundary unit when it belongs to a pair across the cut.
  if (splitsSurrogatePair(text, start)) start++;
  if (splitsSurrogatePair(text, end)) end--;
  const piece = toUSVString(text.slice(start, end));
  if (!Number.isFinite(maxBytes) || Buffer.byteLength(piece) <= maxBytes)
    return piece;
  const bytes = Buffer.from(piece);
  start = tail ? bytes.length - Math.max(0, Math.floor(maxBytes)) : 0;
  end = tail ? bytes.length : Math.max(0, Math.floor(maxBytes));
  while (start < end && (bytes[start] & 0xc0) === 0x80) start++;
  while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80)
    end--;
  return bytes.toString("utf8", start, end);
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return (
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
  );
}

export function sliceHeadSafe(
  text: string,
  maxUnits: number,
  maxBytes = Infinity,
): string {
  return sliceEdge(text, maxUnits, maxBytes, false);
}

export function sliceTailSafe(
  text: string,
  maxUnits: number,
  maxBytes = Infinity,
): string {
  return sliceEdge(text, maxUnits, maxBytes, true);
}

export function truncateHeadTailSafe(
  text: string,
  limits: { maxUnits: number; maxBytes?: number },
  options: {
    headRatio?: number;
    lineSnapMarginRatio?: number;
    marker?: (omittedUnits: number) => string;
  } = {},
): { text: string; truncated: boolean } {
  const maxUnits = Math.max(0, Math.floor(limits.maxUnits));
  const maxBytes = Math.max(0, Math.floor(limits.maxBytes ?? Infinity));
  if (text.length <= maxUnits && Buffer.byteLength(text) <= maxBytes) {
    return { text: toUSVString(text), truncated: false };
  }
  const ratio = Math.min(1, Math.max(0, options.headRatio ?? 0.3));
  const margin = Math.min(1, Math.max(0, options.lineSnapMarginRatio ?? 0.2));
  const marker =
    options.marker ??
    ((n: number): string => `\n... [${String(n)} UTF-16 units omitted] ...\n`);
  // Reserve for the full omission count first. Usual numeric notices need one
  // pass; custom notices can reserve more space if their final label grows.
  const fullMarker = toUSVString(marker(text.length));
  let markerUnits = fullMarker.length;
  let markerBytes = Buffer.byteLength(fullMarker);
  while (markerUnits < maxUnits && markerBytes < maxBytes) {
    const units = Math.min(text.length, maxUnits - markerUnits);
    const bytes = maxBytes - markerBytes;
    const headUnits = Math.floor(units * ratio);
    const headBytes = Number.isFinite(bytes)
      ? Math.floor(bytes * ratio)
      : Infinity;
    let head = sliceHeadSafe(text, headUnits, headBytes);
    let tail = sliceTailSafe(
      text,
      units - headUnits,
      Number.isFinite(bytes) ? bytes - headBytes : Infinity,
    );
    const headBreak = head.lastIndexOf("\n");
    if (headBreak >= 0 && head.length - headBreak - 1 <= head.length * margin)
      head = head.slice(0, headBreak + 1);
    const tailBreak = tail.indexOf("\n");
    if (tailBreak >= 0 && tailBreak + 1 <= tail.length * margin)
      tail = tail.slice(tailBreak + 1);
    const label = toUSVString(marker(text.length - head.length - tail.length));
    const labelBytes = Buffer.byteLength(label);
    if (label.length <= markerUnits && labelBytes <= markerBytes) {
      return { text: head + label + tail, truncated: true };
    }
    markerUnits = Math.max(markerUnits, label.length);
    markerBytes = Math.max(markerBytes, labelBytes);
  }
  return {
    text: sliceHeadSafe(fullMarker, maxUnits, maxBytes),
    truncated: true,
  };
}

export function truncateIfTooLong(
  result: string,
  tokenLimit?: number,
  maxBytes?: number,
): string;
export function truncateIfTooLong(
  result: readonly string[],
  tokenLimit?: number,
  maxBytes?: number,
): string[];
export function truncateIfTooLong(
  result: string | readonly string[],
  tokenLimit = DEFAULT_TOKEN_LIMIT,
  maxBytes = TOOL_OUTPUT_MAX_BYTES,
): string | string[] {
  const limit = Math.max(0, Math.floor(tokenLimit * CHARS_PER_TOKEN));
  if (typeof result === "string") {
    if (result.length <= limit && Buffer.byteLength(result) <= maxBytes)
      return toUSVString(result);
    const suffix = sliceHeadSafe(
      "\n\n" + TRUNCATION_GUIDANCE,
      Infinity,
      maxBytes,
    );
    return (
      sliceHeadSafe(result, limit, maxBytes - Buffer.byteLength(suffix)) +
      suffix
    );
  }

  const output: string[] = [];
  let units = 0;
  let bytes = 0;
  for (const item of result) {
    const itemBytes = Buffer.byteLength(item) + (output.length ? 1 : 0);
    if (units + item.length > limit || bytes + itemBytes > maxBytes) {
      // Array output describes complete paths. Make room for the marker by
      // removing complete entries, counting the separators used by join("\n").
      const marker = sliceHeadSafe(TRUNCATION_GUIDANCE, Infinity, maxBytes);
      while (
        output.length &&
        bytes + 1 + Buffer.byteLength(marker) > maxBytes
      ) {
        const removed = output.pop() ?? "";
        bytes -= Buffer.byteLength(removed) + (output.length ? 1 : 0);
      }
      output.push(marker);
      break;
    }
    output.push(toUSVString(item));
    units += item.length;
    bytes += itemBytes;
  }
  return output;
}
