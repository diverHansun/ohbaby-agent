import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { UiMessage, UiMessagePart, UiToolCall } from "ohbaby-sdk";
import {
  MessageRow,
  pairToolCallResult,
  renderMessageParts,
} from "./message-row.js";
import { createTheme } from "../../theme/index.js";

describe("pairToolCallResult", () => {
  it("pairs a tool call with the immediately following matching result", () => {
    const call = toolCall("call_1");
    const result = {
      result: { callId: "call_1", output: "ok" },
      type: "tool-result" as const,
    };

    const paired = pairToolCallResult([
      { text: "before", type: "text" },
      { call, type: "tool-call" },
      result,
      { text: "after", type: "text" },
    ]);

    expect(paired).toHaveLength(3);
    expect(paired[0]).toMatchObject({ kind: "part", index: 0 });
    expect(paired[1]).toMatchObject({
      call,
      index: 1,
      kind: "tool",
      result: result.result,
    });
    expect(paired[2]).toMatchObject({ kind: "part", index: 3 });
  });

  it("does not pair a tool call with an unrelated result", () => {
    const paired = pairToolCallResult([
      { call: toolCall("call_1"), type: "tool-call" },
      {
        result: { callId: "call_2", output: "other" },
        type: "tool-result",
      },
    ]);

    expect(paired.map((part) => part.kind)).toEqual(["tool", "part"]);
    expect(paired[0]).toMatchObject({ kind: "tool", result: undefined });
  });

  it("pairs tool calls with later matching results", () => {
    const call1 = toolCall("call_1");
    const call2 = toolCall("call_2");
    const result1 = {
      result: { callId: "call_1", output: "first" },
      type: "tool-result" as const,
    };
    const result2 = {
      result: { callId: "call_2", output: "second" },
      type: "tool-result" as const,
    };

    const paired = pairToolCallResult([
      { call: call1, type: "tool-call" },
      { call: call2, type: "tool-call" },
      result1,
      result2,
    ]);

    expect(paired).toEqual([
      { call: call1, index: 0, kind: "tool", result: result1.result },
      { call: call2, index: 1, kind: "tool", result: result2.result },
    ]);
  });
});

describe("MessageRow", () => {
  it("renders a compaction boundary as one muted line", () => {
    const parts = renderMessageParts(
      {
        id: "compact",
        createdAt: "2026-10-13T00:00:00Z",
        role: "system",
        parts: [
          {
            type: "text",
            text: "Compacted (estimated): 92,000 -> 12,000 tokens",
            metadata: { kind: "context-compaction" },
          },
        ],
      },
      100,
      createTheme("dark", 3),
    );
    expect(parts).toMatchObject([
      {
        dimColor: true,
        text: "Compacted (estimated): 92,000 -> 12,000 tokens",
      },
    ]);
    expect(parts).toHaveLength(1);
  });
  it("keeps historical user message text readable while muting only the gutter", () => {
    const theme = createTheme("dark", 3);
    const message = userMessage([
      { text: "please inspect the repo", type: "text" },
    ]);

    const rendered = renderMessageParts(message, 80, theme);

    expect(rendered[0]).toMatchObject({
      backgroundColor: theme.message.userBlockBg,
      color: theme.role.user,
      gutterColor: theme.message.userGutter,
      text: "please inspect the repo",
    });
  });

  it("hides transient and persisted reasoning without Thought headings", () => {
    const theme = createTheme("dark", 3);
    for (const status of ["streaming", "completed"] as const) {
      const message = {
        ...assistantMessage([
          { type: "reasoning" as const, text: "private reasoning" },
          { text: "visible answer", type: "text" as const },
        ]),
        status,
      };
      const parts = renderMessageParts(message, 80, theme, {
        content: "private transient",
        folded: false,
      });
      expect(parts.map((part) => part.text).join("\n")).toBe("visible answer");
    }
  });

  it("aligns wrapped historical user message lines under the muted gutter", () => {
    const message = userMessage([
      { text: "please inspect the repository now", type: "text" },
    ]);

    const app = render(<MessageRow contentWidth={16} message={message} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("│ please");
    expect(frame).toContain("│ the repository");
  });

  it("marks a length-truncated assistant message in the rendered output", () => {
    const message: UiMessage = {
      ...assistantMessage([{ text: "partial answer", type: "text" }]),
      finishReason: "length",
      status: "completed",
    };

    const app = render(<MessageRow contentWidth={80} message={message} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("partial answer");
    expect(frame).toContain("output truncated");
  });

  it.each([
    ["text", "response cut off"],
    ["tool_calls", "response cut off; tool calls not executed"],
    ["no_text", "response cut off; no visible text"],
  ] as const)("renders a continued %s step with a dim note", (kind, label) => {
    const message: UiMessage = {
      ...assistantMessage(
        kind === "text" ? [{ text: "saved body", type: "text" }] : [],
      ),
      status: "error",
      finishReason: "error",
    };
    const theme = createTheme("dark", 3);
    const parts = renderMessageParts(
      { ...message, outputLimit: kind },
      80,
      theme,
    );
    expect(parts.at(-1)).toMatchObject({
      text: label,
      dimColor: true,
    });
    expect(renderMessageParts(message, 80, theme)).not.toContainEqual(
      expect.objectContaining({ text: label }),
    );
  });

  it("T7: shows image syntax in a user's message as typed", () => {
    const message: UiMessage = {
      id: "u-image",
      createdAt: "2026-11-29T00:00:00Z",
      role: "user",
      parts: [{ text: "look ![a](/tmp/x.png)", type: "text" }],
    };

    const app = render(<MessageRow contentWidth={80} message={message} />);

    expect(app.lastFrame()).toContain("![a](/tmp/x.png)");
  });

  it("does not mark assistant messages that finished normally", () => {
    const message: UiMessage = {
      ...assistantMessage([{ text: "complete answer", type: "text" }]),
      finishReason: "stop",
      status: "completed",
    };

    const app = render(<MessageRow contentWidth={80} message={message} />);

    expect(app.lastFrame()).not.toContain("output truncated");
  });

  it("does not mark a still-streaming assistant message", () => {
    const message: UiMessage = {
      ...assistantMessage([{ text: "streaming answer", type: "text" }]),
      status: "streaming",
    };

    const app = render(<MessageRow contentWidth={80} message={message} />);

    expect(app.lastFrame()).not.toContain("output truncated");
  });

  it("renders a paired completed tool call with inline saved output", () => {
    const theme = createTheme("dark", 3);
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: { command: "pnpm test" },
          status: "completed",
        },
        type: "tool-call",
      },
      {
        result: { callId: "call_1", output: "ok" },
        type: "tool-result",
      },
    ]);

    const rendered = renderMessageParts(message, 80, theme);
    expect(rendered[0]).toMatchObject({
      text: "Bash pnpm test\n  ok",
    });
    expect(rendered[0].segments?.[0]).toEqual({
      color: theme.tool.name,
      text: "Bash",
    });

    const app = render(<MessageRow contentWidth={80} message={message} />);

    expect(app.lastFrame()).toContain("Bash pnpm test");
  });

  it("keeps tool name and argument colors when a completed tool line wraps", () => {
    const theme = createTheme("dark", 3);
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: {
            command: "pnpm test --filter packages/ohbaby-cli --runInBand",
          },
          status: "completed",
        },
        type: "tool-call",
      },
      {
        result: { callId: "call_1", output: "ok" },
        type: "tool-result",
      },
    ]);

    const rendered = renderMessageParts(message, 24, theme);

    const first = rendered[0];
    if (!first.segments) {
      throw new Error("Expected wrapped tool label segments");
    }
    expect(first.segments[0]).toEqual({ color: theme.tool.name, text: "Bash" });
    expect(first.segments[1]?.color).toBe(theme.tool.arg);
    expect(first.text).toContain("\n");
    expect(first.text).toContain("…");
  });

  it("keeps failed suffix color when a tool error wraps", () => {
    const theme = createTheme("dark", 3);
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: { command: "pnpm test" },
          status: "failed",
        },
        type: "tool-call",
      },
      {
        result: {
          callId: "call_1",
          error:
            "Permission denied because the requested command touches protected files",
          output: "",
        },
        type: "tool-result",
      },
    ]);

    const rendered = renderMessageParts(message, 26, theme);

    const first = rendered[0];
    if (!first.segments) {
      throw new Error("Expected wrapped failed tool label segments");
    }
    const failedText = first.segments
      .filter((segment) => segment.color === theme.tool.failed)
      .map((segment) => segment.text)
      .join("");
    expect(failedText).toContain("\n");
    expect(failedText.replace(/\s+/gu, " ")).toContain("Permission denied");
  });

  it("marks completed tool rows in the running marker's columns", () => {
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: { command: "pnpm test" },
          status: "completed",
        },
        type: "tool-call",
      },
      {
        result: { callId: "call_1", output: "ok" },
        type: "tool-result",
      },
    ]);

    const app = render(<MessageRow contentWidth={80} message={message} />);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("✓ Bash pnpm test");
    expect(frame).toContain("    ok");
  });

  it("renders an unpaired running tool call with a still marker", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: { command: "pnpm test" },
          status: "running",
          execution: {
            phase: "executing",
            phaseStartedAt: 1000,
            createdAt: 0,
            executionStartedAt: 1000,
          },
        },
        type: "tool-call",
      },
    ]);

    const app = render(<MessageRow contentWidth={80} message={message} />);

    try {
      expect(app.lastFrame()).toContain("● Bash pnpm test");
      // Without a server clock sample nothing ticks, the marker included.
      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      app.unmount();
      setIntervalSpy.mockRestore();
    }
  });

  it("keeps running tool label colors stable", () => {
    const theme = createTheme("dark", 3);
    const message = assistantMessage([
      {
        call: {
          ...toolCall("call_1"),
          input: { command: "pnpm test" },
          status: "running",
          execution: {
            phase: "executing",
            phaseStartedAt: 1000,
            createdAt: 0,
            executionStartedAt: 1000,
          },
        },
        type: "tool-call",
      },
    ]);

    const rendered = renderMessageParts(message, 80, theme);

    expect(rendered[0]).toMatchObject({
      segments: [
        { color: theme.tool.name, text: "Bash" },
        { color: theme.tool.arg, text: " pnpm test" },
      ],
    });
  });
});

function assistantMessage(parts: readonly UiMessagePart[]): UiMessage {
  return {
    createdAt: "2026-06-07T00:00:00.000Z",
    id: "message_1",
    parts,
    role: "assistant",
  };
}

function userMessage(parts: readonly UiMessagePart[]): UiMessage {
  return {
    createdAt: "2026-06-07T00:00:00.000Z",
    id: "message_user",
    parts,
    role: "user",
  };
}

function toolCall(id: string): UiToolCall {
  return {
    id,
    input: {},
    name: "bash",
    status: "running",
  };
}

it("marks legacy pending tools as waiting without executing facts", () => {
  const message = {
    id: "wait",
    role: "assistant" as const,
    createdAt: "2026-01-01",
    parts: [
      {
        type: "tool-call" as const,
        call: { id: "c", name: "bash", input: {}, status: "pending" as const },
      },
    ],
  };
  expect(
    renderMessageParts(message, 80, createTheme("dark", 3)).map(
      (part) => part.marker?.symbol,
    ),
  ).toEqual(["○"]);
});

it.each(["dark", "light"] as const)(
  "separates tool categories from neutral arguments in %s mode",
  (mode) => {
    const theme = createTheme(mode, 3);
    for (const [name, color] of [
      ["read", theme.tool.read],
      ["grep", theme.tool.read],
      ["edit", theme.tool.edit],
      ["write", theme.tool.edit],
      ["bash", theme.tool.name],
    ]) {
      const parts = renderMessageParts(
        assistantMessage([
          {
            type: "tool-call",
            call: {
              id: name,
              name,
              input: { path: "src/中文文件.ts" },
              status: "completed",
            },
          },
        ]),
        80,
        theme,
      );
      expect(parts[0]).toMatchObject({
        segments: [
          { color },
          { color: theme.text.normal, text: " src/中文文件.ts" },
        ],
      });
    }
  },
);

it("wraps Chinese and emoji user text within a full width neutral area", () => {
  const parts = renderMessageParts(
    userMessage([{ type: "text", text: "中文🙂中文🙂中文🙂" }]),
    10,
    createTheme("dark", 3),
  );
  expect(parts[0]).toMatchObject({
    width: 10,
    backgroundColor: createTheme("dark", 3).message.userBlockBg,
  });
  const app = render(
    <MessageRow
      contentWidth={12}
      message={userMessage([{ type: "text", text: "中文🙂中文🙂中文🙂" }])}
    />,
  );
  expect(app.lastFrame()).toContain("│ 中文🙂中文");
  expect(app.lastFrame()).not.toContain("| ");
  app.unmount();
});

it("renders reasoning save failures as readable errors without exposing reasoning", () => {
  const theme = createTheme("dark", 3);
  const parts = renderMessageParts(
    assistantMessage([
      { type: "reasoning", text: "private", saveState: "failed" },
    ]),
    80,
    theme,
  );
  expect(parts).toHaveLength(1);
  expect(parts[0]).toMatchObject({
    color: theme.status.error,
    dimColor: false,
    text: "Reasoning could not be saved",
  });
});

it.each(["web_search", "web_fetch"])(
  "uses the read category for registered %s tool",
  (name) => {
    const theme = createTheme("dark", 3);
    const parts = renderMessageParts(
      assistantMessage([
        {
          type: "tool-call",
          call: {
            id: name,
            name,
            input: { query: "search" },
            status: "completed",
          },
        },
      ]),
      80,
      theme,
    );
    expect(parts[0]).toMatchObject({
      segments: [{ color: theme.tool.read }, { color: theme.tool.arg }],
    });
  },
);

it("bounds executing long tool summaries and sanitizes the drawn segments", () => {
  const theme = createTheme("dark", 3);
  const message = assistantMessage([
    {
      type: "tool-call",
      call: {
        ...toolCall("running-long"),
        input: {
          command:
            "long-command ".repeat(30) + "\u001b[2J\u001b]52;c;private\u0007",
        },
        status: "running",
        execution: {
          createdAt: 1,
          phase: "executing",
          phaseStartedAt: 1,
          executionStartedAt: 1,
        },
      },
    },
  ]);
  const parts = renderMessageParts(message, 24, theme);
  const running = parts[0];
  const actual = running.segments?.map((segment) => segment.text).join("");
  expect(actual).toBe(running.text);
  expect(actual).not.toContain("[2J");
  expect(actual).not.toContain("52;");
  expect(running.text.split("\n")).toHaveLength(2);
});

it("shows saved orphan result output instead of silently hiding older records", () => {
  const theme = createTheme("dark", 3);
  const message = assistantMessage([
    {
      type: "tool-result",
      result: { callId: "legacy-unpaired", output: "SAVED-ORPHAN-BODY" },
    },
  ]);
  expect(renderMessageParts(message, 60, theme)[0]).toMatchObject({
    text: "SAVED-ORPHAN-BODY",
  });
});

it.each([true, false])(
  "folds only a trusted error line and preserves the receipt (paired %s)",
  (paired) => {
    const theme = createTheme("dark", 3);
    const result = {
      callId: "c",
      output: "Write r1 unconfirmed. Do not replay.",
      error: "Access was denied.\nWorkspace w1 · Write · EACCES",
    };
    const draw = (marked: boolean, expanded: boolean): string => {
      const message = assistantMessage([
        ...(paired
          ? [
              {
                type: "tool-call" as const,
                call: {
                  id: "c",
                  name: "write",
                  input: { file_path: "out" },
                  status: "failed" as const,
                },
              },
            ]
          : []),
        {
          type: "tool-result",
          result: {
            ...result,
            ...(marked ? { hasErrorSummary: true as const } : {}),
          },
        },
      ]);
      return renderMessageParts(message, 64, theme, undefined, expanded)[0]
        .text;
    };
    expect(draw(true, false)).toContain("Access was denied.");
    expect(draw(true, false)).not.toContain("EACCES");
    expect(draw(true, true)).toContain("EACCES");
    expect(draw(true, true)).toContain("Do not replay.");
    expect(draw(false, false)).toContain("EACCES");
  },
);
