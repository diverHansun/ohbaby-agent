import { useInput, useStdin, useStdout } from "ink";
import { useEffect, useState } from "react";
import {
  createTerminalSequenceScanner,
  terminalInputText,
} from "./terminal-sequences.js";

const ENABLE_FOCUS_REPORTS = "\x1b[?1004h";
const DISABLE_FOCUS_REPORTS = "\x1b[?1004l";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

/**
 * Whether the terminal window has focus, from its own reports (DECSET 1004).
 * Starts true: the user just typed the command here, and a terminal that
 * never reports stays that way. A key or a paste proves focus too; the wheel
 * does not, since it also scrolls a window in the background.
 *
 * Like useTranscriptMouse, this only observes the chunks Ink reads. Ink
 * consumes the reports, so they never become prompt text.
 */
export function useTerminalFocus(): boolean {
  const { stdin, setRawMode, isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const [focused, setFocused] = useState(true);
  useInput(() => {
    setFocused(true);
  });
  useEffect(() => {
    if (!isRawModeSupported || !("isTTY" in stdout) || stdout.isTTY !== true)
      return;
    const scanner = createTerminalSequenceScanner();
    const handleData = (chunk: unknown): void => {
      for (const sequence of scanner.push(terminalInputText(chunk))) {
        if (sequence === FOCUS_IN) setFocused(true);
        else if (sequence === FOCUS_OUT) setFocused(false);
      }
    };
    setRawMode(true);
    stdin.on("data", handleData);
    stdout.write(ENABLE_FOCUS_REPORTS);
    return (): void => {
      stdin.removeListener("data", handleData);
      stdout.write(DISABLE_FOCUS_REPORTS);
      setRawMode(false);
    };
  }, [isRawModeSupported, setRawMode, stdin, stdout]);
  return focused;
}
