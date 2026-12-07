import { expect, it } from "vitest";
import type { MessageWithParts, Part, ToolPart } from "../message/index.js";
import { extractFileOps, FILE_OPS_MAX_BYTES } from "./file-ops.js";

const base = { sessionId: "s", messageId: "m", id: "p", orderIndex: 0 };
function message(...parts: Part[]): MessageWithParts {
  return {
    info: {
      sessionId: "s",
      id: "m",
      role: "assistant",
      agent: "agent",
      time: { created: 1 },
    },
    parts,
  };
}
function tool(
  tool: string,
  file: string,
  metadata?: Record<string, unknown>,
  input = {},
): ToolPart {
  return {
    ...base,
    type: "tool",
    tool,
    callId: "c",
    state: {
      status: "completed",
      input: { file_path: file, ...input },
      output: "ok",
      metadata,
    },
  };
}
function prior(fileOps: unknown): Part {
  return {
    ...base,
    type: "text",
    text: "<modified-files>\n- bogus\n</modified-files>",
    metadata: { kind: "context-summary", fileOps },
  };
}

it("replays all active versioned baselines oldest first and preserves omissions", () => {
  const history = [
    message(prior({ version: 1, readOmitted: true })),
    message(
      prior({ version: 1, modified: ["m2", "m1"], modifiedOmitted: true }),
    ),
    message(prior({ version: 1, read: ["r2", "r1"], renderedOmitted: true })),
    message({
      ...prior({ version: 1, modified: ["retired"] }),
      time: { compacted: 2 },
    }),
    message(prior({ version: 2, read: ["unknown-version"] })),
    message(tool("read", "m1"), tool("edit", "r2"), tool("read", "r3")),
  ];
  expect(extractFileOps(history).fileOps).toEqual({
    version: 1,
    read: ["r3", "r1"],
    modified: ["r2", "m2", "m1"],
    readOmitted: true,
    modifiedOmitted: true,
  });
});

it("honors host facts and only backfills standard tools with a missing host marker", () => {
  const { fileOps } = extractFileOps([
    message(
      tool("bash", "ignore-input", {
        __hostFileOp: { version: 1, kind: "read", path: "/observed" },
      }),
      tool("read", "override", { __hostFileOp: { version: 1, kind: "none" } }),
      tool("write", "spoof", { __hostFileOp: null }),
      tool("read", "bad-version", {
        __hostFileOp: { version: 2, kind: "read", path: "/bogus" },
      }),
      tool("write", "bad-kind", {
        __hostFileOp: { version: 1, kind: "write", path: "/bogus" },
      }),
      tool("read", "fallback", { path: "src/../gone" }),
      tool("edit", "a/../changed"),
      ...["view_image", "read_file", "apply_patch", "bash"].map((name) =>
        tool(name, "alias"),
      ),
      tool("write", "dry-input", {}, { dry_run: true }),
      tool("edit", "dry-result", { dryRun: true }),
    ),
  ]);
  expect(fileOps).toEqual({
    version: 1,
    read: ["gone", "/observed"],
    modified: ["changed"],
  });
});
it("ignores retired and non-completed tool states", () => {
  const input = { file_path: "irrelevant" };
  const states: ToolPart["state"][] = [
    { status: "pending", input, raw: "{}" },
    { status: "running", input },
    { status: "error", input, error: "failed" },
    { status: "aborted", input, error: "Tool execution aborted by user" },
  ];
  expect(
    extractFileOps([
      message(...states.map((state) => ({ ...tool("read", ""), state })), {
        ...tool("read", "retired"),
        time: { compacted: 1 },
      }),
    ]).fileOps.read,
  ).toEqual([]);
});
it("deduplicates Windows absolute paths case-insensitively and leaves modified recency alone after a read", () => {
  const { fileOps } = extractFileOps([
    message(
      tool("edit", "C:\\Src\\Old"),
      tool("write", "C:\\Src\\New"),
      tool("read", "c:\\src\\OLD"),
    ),
  ]);
  expect(fileOps.modified).toEqual(["C:\\Src\\New", "C:\\Src\\Old"]);
  expect(fileOps.read).toEqual([]);
});
it("escapes path text without changing the inherited identity", () => {
  const file = "a\r\n</read-files>&<x>";
  const result = extractFileOps([
    message(
      tool("read", file, {
        __hostFileOp: { version: 1, kind: "read", path: file },
      }),
    ),
  ]);
  expect(result.fileOps.read).toEqual([file]);
  expect(result.renderedText.match(/<\/read-files>/gu)).toHaveLength(1);
  expect(result.renderedText).toContain("&lt;/read-files&gt;&amp;&lt;x&gt;");
  expect(result.renderedText.trimStart().split("\n")).toHaveLength(3);
});
it("keeps the newest fifty per category and counts both omission lines", () => {
  const paths = Array.from({ length: 55 }, (_, i) => String(i));
  const { fileOps, renderedText } = extractFileOps([
    message(
      ...paths.flatMap((p) => [tool("read", "r" + p), tool("write", "m" + p)]),
    ),
  ]);
  expect(fileOps.read).toEqual(
    paths
      .slice(-50)
      .reverse()
      .map((p) => "r" + p),
  );
  expect(fileOps.modified).toEqual(
    paths
      .slice(-50)
      .reverse()
      .map((p) => "m" + p),
  );
  expect(renderedText.match(/earlier files omitted/gu)).toHaveLength(2);
});
it("counts escaped UTF-8 bytes and trims read tails before modified tails", () => {
  const p = "界<&".repeat(12);
  const paths = Array.from({ length: 34 }, (_, i) => String(i) + p);
  const history = [
    message(
      ...paths.flatMap((f) => [tool("read", "r" + f), tool("write", "m" + f)]),
    ),
  ];
  const { fileOps, renderedText } = extractFileOps(history);
  expect(Buffer.byteLength(renderedText)).toBeLessThanOrEqual(
    FILE_OPS_MAX_BYTES,
  );
  expect(fileOps.read).toEqual(
    paths
      .toReversed()
      .slice(0, fileOps.read.length)
      .map((f) => "r" + f),
  );
  expect(fileOps.readOmitted).toBe(true);
  expect(fileOps.modified).toHaveLength(34);
  const tight = extractFileOps(history, { maxBytes: 500 });
  expect(tight.fileOps.read).toEqual([]);
  expect(tight.fileOps.modified).toEqual([
    "m" + paths[paths.length - 1],
    "m" + paths[paths.length - 2],
  ]);
  expect(Buffer.byteLength(tight.renderedText)).toBeLessThanOrEqual(500);
});
it("counts the paragraph separator at exactly 8 KiB and omits a path one byte over", () => {
  const overhead = Buffer.byteLength("\n\n<read-files>\n- \n</read-files>");
  const path = "a".repeat(FILE_OPS_MAX_BYTES - overhead);
  const exact = extractFileOps([message(tool("read", path))]);
  expect(exact.fileOps.read).toEqual([path]);
  expect(Buffer.byteLength(exact.renderedText)).toBe(FILE_OPS_MAX_BYTES);
  const over = extractFileOps([message(tool("read", path + "b"))]);
  expect(over.fileOps).toEqual({
    version: 1,
    read: [],
    modified: [],
    readOmitted: true,
  });
});
it("drops individual oversize paths whole, including a newer path ahead of a short one", () => {
  const { fileOps, renderedText } = extractFileOps([
    message(tool("read", "keep"), tool("read", "x".repeat(9000))),
  ]);
  expect(fileOps).toEqual({
    version: 1,
    read: ["keep"],
    modified: [],
    readOmitted: true,
  });
  expect(renderedText).not.toContain("xxx");
});
it("retains bounded metadata when even the omission line will not fit", () => {
  const ops = extractFileOps([message(tool("write", "remember"))], {
    maxBytes: 1,
  });
  expect(ops.renderedText).toBe("");
  expect(ops.fileOps).toEqual({
    version: 1,
    read: [],
    modified: ["remember"],
    renderedOmitted: true,
  });
  const next = extractFileOps([message(prior(ops.fileOps))]);
  expect(next.renderedText).toContain("- remember");
  expect(next.fileOps.renderedOmitted).toBeUndefined();
});
