import type { ModelAudioPart, ModelTextPart } from "./types.js";

export function audioDataUrl(part: ModelAudioPart): string {
  const { data, format } = part.input_audio;
  const mime = format === "mp3" ? "audio/mpeg" : "audio/wav";
  return `data:${mime};base64,${data}`;
}

/** Sidecars exist only on the wire. The durable tool result keeps its call ID. */
export function toolMediaLabel(callId: string): ModelTextPart {
  return { type: "text", text: `Media returned by tool call ${callId}:` };
}
