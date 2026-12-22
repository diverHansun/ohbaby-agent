import { expect, it } from "vitest";
import { rewindNoticeBody, type RewindNotice } from "./rewind.js";

const base: RewindNotice = {
  revision: 3,
  restored: [],
  skipped: [],
  retained: [],
  bash: false,
  mcp: false,
  subagent: false,
};
it("uses the notice revision and describes at most ten retained paths without advice", () => {
  const { text, key } = rewindNoticeBody({
    ...base,
    retained: Array.from({ length: 12 }, (_, i) => "/file-" + String(i)),
  });
  expect(key).toBe("rewind:3");
  expect(text).toContain("removed from this conversation");
  expect(text).toContain("may still be on disk");
  expect(text.match(/^- /gmu)).toHaveLength(10);
  expect(text).toContain("and 2 more");
  expect(text).not.toMatch(/must|should|please|first read|bash|MCP|subagent/iu);
});
it("lists skipped files with reasons and only mentions tools actually used", () => {
  const { text } = rewindNoticeBody({
    ...base,
    subagent: true,
    skipped: [{ path: "a", reason: "no-backup" }],
    restored: ["b"],
  });
  expect(text).toContain("a (no-backup)");
  expect(text).toContain("were restored");
  expect(text).toContain("used subagents");
  expect(text).not.toMatch(/bash|MCP/u);
  expect(rewindNoticeBody({ ...base, bash: true }).text).toContain("used bash");
  expect(rewindNoticeBody({ ...base, mcp: true }).text).toContain(
    "used MCP tools",
  );
});

it("distinguishes retained remote changes from writes pending verification", () => {
  const pending = rewindNoticeBody(base, { retained: 1, pending: 2 });
  expect(pending.text).toContain("Remote file changes were kept.");
  expect(pending.text).toContain("2 remote writes remain unconfirmed.");
  expect(
    rewindNoticeBody(base, { retained: 3, pending: 0 }).text,
  ).not.toContain("unconfirmed");
});
