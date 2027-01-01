import { expect, it } from "vitest";
import { createTerminalSequenceScanner } from "./terminal-sequences.js";

it("finds reports split anywhere, and none inside a paste", () => {
  const scanner = createTerminalSequenceScanner();
  const found: string[] = [];
  for (const char of "typed\x1b[O\x1b[200~\x1b[I\x1b[O\x1b[201~more\x1b[I")
    found.push(...scanner.push(char));
  expect(found).toEqual(["\x1b[O", "\x1b[I"]);
});
