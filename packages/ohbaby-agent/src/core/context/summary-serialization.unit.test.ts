import { McpToolExecutionError } from "../../mcp/errors.js";
import { expect, it } from "vitest";
import type { MessageWithParts, ToolPart } from "../message/index.js";
import { CONTEXT_SUMMARY_PREAMBLE } from "./compression-prompt.js";
import { serializeHistory } from "./serialization.js";
import {
  estimateHistoryForCompaction,
  findCutPoint,
} from "./compaction-policy.js";
import { serializeHistoryMessages } from "./serializer.js";
import { estimatePreparedRequestHeuristic } from "./token-estimation.js";

function history(tool: string, state: ToolPart["state"]): MessageWithParts[] {
  return [
    {
      info: {
        id: "m",
        role: "assistant",
        agent: "test",
        sessionId: "s",
        time: { created: 1, completed: 2 },
      },
      parts: [
        {
          type: "tool",
          id: "p",
          messageId: "m",
          sessionId: "s",
          orderIndex: 0,
          callId: "c",
          tool,
          state,
        },
      ],
    },
  ];
}

it("counts tool actions and metadata in the same projection sent to the model", () => {
  const read = history("read", {
    status: "completed",
    input: { filePath: "a.txt" },
    output: "",
  });
  const bash = history("bash", {
    status: "completed",
    input: { command: "pwd" },
    output: "",
    metadata: { exitCode: 0, privateDetail: "internal-only" },
  });
  const options = { includeModelContext: false, includeToolContext: true };
  const readSummary = serializeHistory(read, options);
  const bashSummary = serializeHistory(bash, options);
  expect(readSummary).not.toBe(bashSummary);
  expect(readSummary).toContain("read");
  expect(readSummary).toContain("a.txt");
  expect(bashSummary).toContain("pwd");
  expect(bashSummary).toContain("completed");
  expect(bashSummary).toContain("exitCode");
  expect(bashSummary).not.toContain("internal-only");
  expect(serializeHistory(read)).toBe("assistant");
  expect(serializeHistory(bash)).toBe("assistant");
  const counter = { estimateTokens: (text: string): number => text.length };
  for (const sample of [read, bash]) {
    const messages = serializeHistoryMessages(sample);
    expect(estimateHistoryForCompaction(sample, counter)).toBe(
      estimatePreparedRequestHeuristic({ messages, tools: undefined }, counter),
    );
  }
  expect(estimateHistoryForCompaction(bash, counter)).toBeGreaterThan(9);
});

it("counts compatible in-memory reasoning but not display-only reasoning", () => {
  const sample = history("read", {
    status: "completed",
    input: { filePath: "a.txt" },
    output: "result",
  });
  const reasoning = new Map([["m", "reasoning ".repeat(500)]]);
  const counter = { estimateTokens: (text: string): number => text.length };
  const messages = serializeHistoryMessages(sample, reasoning);
  const expected = estimatePreparedRequestHeuristic(
    { messages, tools: undefined },
    counter,
  );
  expect(
    estimateHistoryForCompaction(sample, counter, undefined, reasoning),
  ).toBe(expected);
  expect(expected).toBeGreaterThan(
    estimateHistoryForCompaction(sample, counter) + 4000,
  );
  sample[0] = {
    ...sample[0],
    parts: [
      ...sample[0].parts,
      {
        type: "reasoning",
        text: "display only ".repeat(1000),
        id: "display",
        messageId: "m",
        sessionId: "s",
        orderIndex: 1,
      },
    ],
  };
  expect(
    estimateHistoryForCompaction(sample, counter, undefined, reasoning),
  ).toBe(expected);
});

it("uses active reasoning when accumulating individual tail messages", () => {
  const tool = history("read", {
    status: "completed",
    input: {},
    output: "result",
  });
  const textMessage = (id: string, text: string): MessageWithParts => ({
    info: {
      id,
      role: "user",
      agent: "test",
      sessionId: "s",
      time: { created: 1 },
    },
    parts: [
      {
        type: "text",
        id: `${id}-part`,
        messageId: id,
        sessionId: "s",
        orderIndex: 0,
        text,
      },
    ],
  });
  const input = {
    history: [
      textMessage("old", "x".repeat(10_000)),
      ...tool,
      textMessage("latest", "continue"),
    ],
    keepRecentTokens: 1000,
    tokenCounter: { estimateTokens: (text: string): number => text.length },
  };
  expect(findCutPoint(input).firstKeptIndex).toBe(1);
  expect(
    findCutPoint({
      ...input,
      activeReasoningByMessageId: new Map([["m", "r".repeat(2000)]]),
    }).firstKeptIndex,
  ).toBe(2);
});

it("preserves aborted partial results and clearly marks the action incomplete", () => {
  const input = history("bash", {
    status: "aborted",
    input: { command: "task" },
    output: "partial progress",
    error: "Tool execution aborted by user",
  });
  const summary = serializeHistory(input, {
    includeModelContext: false,
    includeToolContext: true,
  });
  expect(summary).toContain("aborted");
  expect(summary).toContain("partial progress");
  expect(summary).toContain("Tool execution aborted by user");
  expect(summary).toContain("task");
  expect(serializeHistory(input)).toBe(
    "assistant: Tool execution aborted by user",
  );
});

it("wraps an existing summary once without changing its stored body", () => {
  const text =
    "## Key Decisions\n- Reuse the current API.\n\n<read-files>\na.txt\n</read-files>";
  const summary: MessageWithParts = {
    info: {
      id: "m",
      role: "assistant",
      agent: "test",
      sessionId: "s",
      time: { created: 1, completed: 2 },
    },
    parts: [
      {
        type: "text",
        id: "p",
        messageId: "m",
        sessionId: "s",
        orderIndex: 0,
        metadata: { kind: "context-summary" },
        text,
      },
    ],
  };
  expect(serializeHistoryMessages([summary])).toEqual([
    {
      role: "user",
      content: `${CONTEXT_SUMMARY_PREAMBLE}\n\n<context_summary>\n${text}\n</context_summary>`,
    },
  ]);
  expect(
    serializeHistoryMessages([
      {
        ...summary,
        parts: summary.parts.map((part) => ({ ...part, text: " " })),
      },
    ]),
  ).toEqual([]);
});

it("replays legacy MCP values once and budgets escaped metadata in chat and summary", () => {
  const project = (state: ToolPart["state"]): string => {
    const sample = history("mcp_tool", state);
    const chat = serializeHistoryMessages(sample).at(-1)?.content;
    if (typeof chat !== "string") throw new Error("missing tool result");
    expect(
      serializeHistory(sample, { includeToolContext: true })
        .split("\n")
        .slice(1)
        .join("\n"),
    ).toBe(chat);
    expect(Buffer.byteLength(chat)).toBeLessThanOrEqual(65536);
    return chat;
  };
  for (const value of [false, 0, "", null, { b: 2, a: 1 }]) {
    const metadata = {
      source: "mcp",
      server: "test",
      tool: "lookup",
      structuredContent: value,
    };
    const unique = project({
      status: "completed",
      input: {},
      metadata,
      output: "summary",
    });
    expect(unique).toContain(`"structuredContent":${JSON.stringify(value)}`);
    const text =
      value && typeof value === "object"
        ? '{"a":1,"b":2}'
        : JSON.stringify(value);
    expect(
      project({ status: "completed", input: {}, metadata, output: text }),
    ).not.toContain("structuredContent");
    const wrapped = new McpToolExecutionError(
      metadata.server,
      metadata.tool,
      new Error(text),
    );
    const error = JSON.stringify({
      status: "error",
      error: { type: "ExecutionError", message: wrapped.message },
    });
    expect(
      project({
        status: "error",
        input: {},
        metadata: { ...metadata, isError: true },
        error,
      }),
    ).not.toContain("structuredContent");
  }
  const chat = project({
    input: {},
    status: "completed",
    output: "head" + "界".repeat(80000) + "tail",
    metadata: {
      source: "mcp",
      server: "test",
      structuredContent: { data: '\\"'.repeat(80_000) },
    },
  });
  expect(chat).toContain("head");
  expect(chat).toContain("tail");
  expect(chat.endsWith("</tool_metadata>")).toBe(true);
  const encoded = chat
    .split("<tool_metadata>\n")[1]
    .split("\n</tool_metadata>")[0];
  const projected = JSON.parse(encoded) as Record<string, unknown>;
  expect(projected.server).toBe("test");
  expect(typeof projected.structuredContent).toBe("string");
});
