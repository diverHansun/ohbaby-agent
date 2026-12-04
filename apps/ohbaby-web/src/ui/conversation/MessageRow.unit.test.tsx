// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessageRow } from "./MessageRow.js";

it("renders the compaction boundary with the muted inline presentation", () => {
  const html = renderToStaticMarkup(
    <MessageRow
      message={{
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
      }}
    />,
  );
  expect(html).toContain("ohb-message-compaction");
  expect(html).toContain("Compacted (estimated)");
});

it.each(["live", "saved"] as const)(
  "keeps %s reasoning text keyboard reachable separately from its disclosure",
  (source) => {
    const text = "First line\n  indented detail\n" + "identifier".repeat(40);
    const container = document.createElement("div");
    container.innerHTML = renderToStaticMarkup(
      <MessageRow
        message={{
          id: "reasoning",
          createdAt: "2026-10-16T00:00:00Z",
          role: "assistant",
          parts:
            source === "saved"
              ? [{ type: "reasoning", text, endReason: "normal" }]
              : [],
        }}
        reasoning={
          source === "live" ? { content: text, folded: false } : undefined
        }
      />,
    );
    const details = container.querySelector("details");
    const body = details?.querySelector("pre");
    expect(details?.querySelector("summary")?.textContent).toBe("Thought");
    expect(body?.textContent).toBe(text);
    expect(body?.tabIndex).toBe(0);
    expect(body?.getAttribute("aria-label")).toBe("Reasoning content");
    expect(details?.open).toBe(source === "live");
  },
);

it("renders nothing for a message with no parts and no reasoning (T13)", () => {
  const empty = {
    id: "empty",
    createdAt: "2026-11-20T00:00:00Z",
    role: "assistant" as const,
    parts: [],
  };
  expect(renderToStaticMarkup(<MessageRow message={empty} />)).toBe("");
  expect(
    renderToStaticMarkup(
      <MessageRow
        message={empty}
        reasoning={{ content: "thinking", folded: false }}
      />,
    ),
  ).toContain("thinking");
});

it.each([
  ["text", "response cut off"],
  ["tool_calls", "response cut off; tool calls not executed"],
  ["no_text", "response cut off; no visible text"],
] as const)("renders a continued %s step with a quiet note", (kind, label) => {
  const message = {
    id: "step",
    role: "assistant" as const,
    createdAt: "2026",
    status: "error" as const,
    finishReason: "error",
    parts:
      kind === "text" ? [{ type: "text" as const, text: "saved body" }] : [],
  };
  const node = document.createElement("div");
  node.innerHTML = renderToStaticMarkup(
    <MessageRow message={{ ...message, outputLimit: kind }} />,
  );
  expect(node.querySelector("small")?.textContent).toBe(label);
  expect(node.querySelector('[role="alert"]')).toBeNull();
  node.innerHTML = renderToStaticMarkup(<MessageRow message={message} />);
  expect(node.querySelector("small")).toBeNull();
});
