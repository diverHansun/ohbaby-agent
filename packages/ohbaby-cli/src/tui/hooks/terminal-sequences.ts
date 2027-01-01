const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_SEQUENCE_LENGTH = 64;

/**
 * Picks complete CSI sequences out of raw terminal input, across chunk
 * boundaries. Ordinary text is skipped, and so is anything inside a bracketed
 * paste: pasted bytes that look like a report are not one.
 */
export function createTerminalSequenceScanner(): {
  push(chunk: string): string[];
} {
  let pending = "";
  let pasting = false;
  return {
    push(chunk): string[] {
      pending += chunk;
      const sequences: string[] = [];
      while (pending !== "") {
        if (pasting) {
          const end = pending.indexOf(PASTE_END);
          if (end < 0) {
            pending = pending.slice(-(PASTE_END.length - 1));
            break;
          }
          pending = pending.slice(end + PASTE_END.length);
          pasting = false;
          continue;
        }
        const escape = pending.indexOf("\x1b");
        if (escape < 0) {
          pending = "";
          break;
        }
        pending = pending.slice(escape);
        if (pending.length < 2) break;
        if (pending[1] !== "[") {
          pending = pending.slice(1);
          continue;
        }
        let end = 2;
        while (end < pending.length && end < MAX_SEQUENCE_LENGTH) {
          const code = pending.charCodeAt(end);
          if (code < 0x20 || code > 0x3f) break;
          end++;
        }
        if (end === pending.length && end < MAX_SEQUENCE_LENGTH) break;
        const final = pending.charCodeAt(end);
        if (end >= MAX_SEQUENCE_LENGTH || final < 0x40 || final > 0x7e) {
          pending = pending.slice(1);
          continue;
        }
        const sequence = pending.slice(0, end + 1);
        pending = pending.slice(end + 1);
        if (sequence === PASTE_START) pasting = true;
        else sequences.push(sequence);
      }
      return sequences;
    },
  };
}

/** The text of one stdin "data" event; Ink may set an encoding or not. */
export function terminalInputText(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  return Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
}
