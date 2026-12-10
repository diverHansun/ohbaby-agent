import { expect, it } from "vitest";
import {
  buildCompressionPrompt,
  COMPRESSION_PROMPT,
} from "./compression-prompt.js";

it("specifies the structured handoff and its language", () => {
  expect(
    [...COMPRESSION_PROMPT.matchAll(/^## (.+)$/gm)].map((entry) => entry[1]),
  ).toEqual([
    "Goal",
    "Current State",
    "Decisions & Open Questions",
    "User Intent & Feedback",
    "Relevant Files",
    "Next Steps",
  ]);
  expect(COMPRESSION_PROMPT).toMatch(
    /Done \(verified\):.*\n- Done but unverified:.*\n- In progress:.*\n- Blocked:/,
  );
  expect(COMPRESSION_PROMPT).toMatch(/- Decided:.*\n- Open:/);
  expect(COMPRESSION_PROMPT).toContain("(none)");
  expect(COMPRESSION_PROMPT).toMatch(/latest substantive user instructions/i);
  expect(buildCompressionPrompt(undefined, 2876)).toMatch(/2876.*ceiling/i);
  expect(COMPRESSION_PROMPT).toMatch(/at most 15/i);
  expect(COMPRESSION_PROMPT).toMatch(/previous checkpoint/i);
});

it("requires a text-only answer at both ends of the prompt", () => {
  expect(COMPRESSION_PROMPT.split("\n\n")[0]).toMatch(/do not call tools/i);
  expect(COMPRESSION_PROMPT.split("\n\n").at(-1)).toMatch(
    /do not call tools\.$/i,
  );
});

it("inserts a one-time instruction before the final tool reminder", () => {
  const instructions = 'Keep "A  B" and -1\nKeep the checkout path.';
  const prompt = buildCompressionPrompt(instructions);
  expect(prompt).toContain(instructions);
  expect(prompt.slice(prompt.indexOf(instructions) + instructions.length)).toBe(
    "\n\nReminder: respond with the checkpoint text only. Do not call tools.",
  );
  expect(COMPRESSION_PROMPT).not.toContain(
    "Additional instructions from the user",
  );
});
