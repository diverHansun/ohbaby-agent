import { expect, it } from "vitest";
import { COMPRESSION_PROMPT } from "./compression-prompt.js";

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
  expect(COMPRESSION_PROMPT).toMatch(/16384.*ceiling/i);
  expect(COMPRESSION_PROMPT).toMatch(/at most 15/i);
  expect(COMPRESSION_PROMPT).toMatch(/previous checkpoint/i);
});

it("requires a text-only answer at both ends of the prompt", () => {
  expect(COMPRESSION_PROMPT.split("\n\n")[0]).toMatch(/do not call tools/i);
  expect(COMPRESSION_PROMPT.split("\n\n").at(-1)).toMatch(
    /do not call tools\.$/i,
  );
});
