import { useStdin, useStdout } from "ink";
import { useEffect, useEffectEvent } from "react";
import {
  createTerminalSequenceScanner,
  terminalInputText,
} from "./terminal-sequences.js";

const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1000l";

export interface TranscriptMouseWheel {
  readonly delta: -1 | 1;
  /** Zero-based terminal cell coordinates. */
  readonly x: number;
  readonly y: number;
}

/** Observe SGR wheel reports without changing Ink's keyboard/paste stream. */
export function createTranscriptMouseParser(): {
  push(chunk: string): TranscriptMouseWheel[];
} {
  const scanner = createTerminalSequenceScanner();
  return {
    push(chunk): TranscriptMouseWheel[] {
      const events: TranscriptMouseWheel[] = [];
      for (const sequence of scanner.push(chunk)) {
        // eslint-disable-next-line no-control-regex -- SGR terminal mouse report.
        const match = /^\x1b\[<(\d+);(\d+);(\d+)M$/u.exec(sequence);
        if (!match) continue;
        const button = Number(match[1]);
        const x = Number(match[2]);
        const y = Number(match[3]);
        const withoutModifiers = button & ~28;
        if (
          ![button, x, y].every(Number.isSafeInteger) ||
          button > 127 ||
          x < 1 ||
          y < 1 ||
          (withoutModifiers !== 64 && withoutModifiers !== 65)
        )
          continue;
        events.push({
          delta: withoutModifiers === 64 ? -1 : 1,
          x: x - 1,
          y: y - 1,
        });
      }
      return events;
    },
  };
}

/**
 * Ink owns stdin.read() and raw mode. A data listener merely observes the
 * chunks emitted by those reads; it neither reads nor resumes stdin itself.
 * Ink 8 consumes complete unknown CSI reports before keyboard handlers, so
 * mouse events never become prompt text.
 */
export function useTranscriptMouse(
  onWheel: (events: readonly TranscriptMouseWheel[]) => void,
  enabled = true,
): void {
  const { stdin, setRawMode, isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const handleWheel = useEffectEvent(onWheel);
  useEffect(() => {
    if (
      !enabled ||
      !isRawModeSupported ||
      !("isTTY" in stdout) ||
      stdout.isTTY !== true
    )
      return;
    const parser = createTranscriptMouseParser();
    const handleData = (chunk: unknown): void => {
      const events = parser.push(terminalInputText(chunk));
      if (events.length) handleWheel(events);
    };
    setRawMode(true);
    stdin.on("data", handleData);
    stdout.write(ENABLE_MOUSE);
    return (): void => {
      stdin.removeListener("data", handleData);
      stdout.write(DISABLE_MOUSE);
      setRawMode(false);
    };
  }, [enabled, isRawModeSupported, setRawMode, stdin, stdout]);
}
