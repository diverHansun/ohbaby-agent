import {
  sanitizeToolText,
  sliceHeadSafe,
  sliceTailSafe,
} from "../utils/truncate.js";

export const BASH_OUTPUT_MAX_UNITS = 32_000;
const HEAD_UNITS = Math.floor(BASH_OUTPUT_MAX_UNITS * 0.3);
const TAIL_UNITS = BASH_OUTPUT_MAX_UNITS - HEAD_UNITS;

// Escape sequences may span arbitrary chunks. Keep parser state, never their payload.
class PipeText {
  readonly decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  private state:
    | "text"
    | "escape"
    | "intermediate"
    | "csi"
    | "string"
    | "string-escape" = "text";

  decode(chunk?: Uint8Array): string {
    const text = this.decoder.decode(chunk, { stream: chunk !== undefined });
    // eslint-disable-next-line no-control-regex
    if (this.state === "text" && !/[\x1b\x90\x98\x9b\x9d-\x9f]/u.test(text))
      return sanitizeToolText(text);
    const visible: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      switch (this.state) {
        case "text":
          if (c === 0x1b) this.state = "escape";
          else if (c === 0x9b) this.state = "csi";
          else if (c === 0x90 || c === 0x98 || (c >= 0x9d && c <= 0x9f))
            this.state = "string";
          else continue;
          visible.push(text.slice(start, i));
          break;
        case "escape":
          if (c === 0x5b) this.state = "csi";
          else if ("P]X^_".includes(text[i])) this.state = "string";
          else if (c >= 0x20 && c <= 0x2f) this.state = "intermediate";
          else if (c !== 0x1b) this.state = "text";
          break;
        case "intermediate":
        case "csi":
          if (c === 0x1b) this.state = "escape";
          else if (c >= (this.state === "csi" ? 0x40 : 0x30) && c <= 0x7e)
            this.state = "text";
          break;
        case "string":
        case "string-escape":
          if (
            c === 0x07 ||
            c === 0x9c ||
            (this.state === "string-escape" && c === 0x5c)
          )
            this.state = "text";
          else this.state = c === 0x1b ? "string-escape" : "string";
          break;
      }
      start = i + 1;
    }
    if (this.state === "text") visible.push(text.slice(start));
    return sanitizeToolText(visible.join(""));
  }
}

export class ForegroundOutput {
  private readonly pipes = { stdout: new PipeText(), stderr: new PipeText() };
  private head = "";
  private tail = "";
  private totalUnits = 0;

  append(pipe: "stdout" | "stderr", bytes: Uint8Array): void {
    // Custom process streams may deliver multi-MiB chunks. Decode bounded slices.
    for (let i = 0; i < bytes.length; i += 32_768)
      this.add(this.pipes[pipe].decode(bytes.subarray(i, i + 32_768)));
  }

  finish(): void {
    for (const pipe of Object.values(this.pipes)) this.add(pipe.decode());
  }

  snapshot(): { text: string; omittedUnits: number } {
    const omittedUnits = this.totalUnits - this.head.length - this.tail.length;
    const captured = this.head + this.tail;
    return { text: omittedUnits ? captured : captured.trimEnd(), omittedUnits };
  }

  private add(text: string): void {
    if (!text) return;
    if (this.totalUnits === this.head.length && this.head.length < HEAD_UNITS) {
      const prefix = sliceHeadSafe(text, HEAD_UNITS - this.head.length);
      this.head += prefix;
      this.totalUnits += prefix.length;
      text = text.slice(prefix.length);
    }
    this.totalUnits += text.length;
    if (text) this.tail = sliceTailSafe(this.tail + text, TAIL_UNITS);
  }
}
