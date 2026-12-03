import { describe, expect, it } from "vitest";
import type { UiMessagePart } from "ohbaby-sdk";
import { renderToolLabel, renderToolPart } from "./tool-part.js";

describe("renderToolLabel", () => {
  it("keeps a supplementary character whole at the preview boundary", () => {
    const prefix = "a".repeat(176);
    const label = (command: string): string =>
      renderToolLabel(toolCall("bash", "completed", { command }).call);
    expect(label(prefix + "🚀")).toBe("Bash " + prefix + "🚀");
    expect(label(prefix + "🚀tail")).toBe("Bash " + prefix + "...");
  });
  it.each(["", "   "])(
    "labels a failed call with an empty tool name (%j)",
    (name) => {
      expect(renderToolLabel(toolCall(name, "failed", {}).call)).toContain(
        "(Unnamed tool)",
      );
    },
  );
  it("formats running tool calls without a spinner frame", () => {
    expect(
      renderToolLabel(
        toolCall("bash", "running", { command: "pnpm test" }).call,
      ),
    ).toBe("Bash pnpm test");
  });

  it("formats pending tool calls without a spinner frame", () => {
    expect(
      renderToolLabel(
        toolCall("bash", "pending", { command: "pnpm test" }).call,
      ),
    ).toBe("Bash pnpm test");
  });

  it("formats completed tool calls without a leading slot", () => {
    expect(
      renderToolLabel(
        toolCall("bash", "completed", { command: "pnpm test" }).call,
      ),
    ).toBe("Bash pnpm test");
  });
});

describe("renderToolPart", () => {
  it("hides successful result bodies", () => {
    expect(
      renderToolPart({
        result: {
          callId: "call_1",
          output: "raw output",
        },
        type: "tool-result",
      }),
    ).toBe("");
  });
});

function toolCall(
  name: string,
  status: "pending" | "running" | "completed" | "failed",
  input: Record<string, unknown>,
): Extract<UiMessagePart, { readonly type: "tool-call" }> {
  return {
    call: {
      id: "call_1",
      input,
      name,
      status,
    },
    type: "tool-call",
  };
}

it("does not expose subagent prompts and uses only declared name or object fields", () => {
  expect(
    renderToolLabel(
      toolCall("subagent_run", "completed", {
        prompt: "INTERNAL PRIVATE PROMPT",
      }).call,
    ),
  ).toBe("Subagent Run");
  expect(
    renderToolLabel(
      toolCall("subagent_run", "completed", {
        name: "Audit UI",
        prompt: "PRIVATE",
      }).call,
    ),
  ).toBe("Subagent Run Audit UI");
  expect(
    renderToolLabel(
      toolCall("subagent_status", "completed", { subagent_id: "agent-1" }).call,
    ),
  ).toBe("Subagent Status");
});

it("labels failure and approval independently of color", () => {
  expect(renderToolLabel(toolCall("bash", "failed", {}).call)).toContain(
    "failed",
  );
  expect(
    renderToolLabel({
      ...toolCall("bash", "pending", {}).call,
      execution: {
        phase: "awaiting-approval",
        phaseStartedAt: 1,
        createdAt: 1,
      },
    }),
  ).toContain("approval");
});

it("labels agent spawn and send with names or IDs without exposing instructions", () => {
  expect(
    renderToolLabel(
      toolCall("agent", "completed", {
        action: "spawn",
        name: "Audit UI",
        prompt: "PRIVATE",
      }).call,
    ),
  ).toBe("Agent Audit UI");
  expect(
    renderToolLabel(
      toolCall("agent", "completed", {
        action: "send",
        agent_id: "agent-1",
        message: "PRIVATE",
      }).call,
    ),
  ).toBe("Agent agent-1");
  expect(
    renderToolLabel(
      toolCall("agent", "completed", {
        action: "monitor",
        agent_ids: ["agent-1"],
      }).call,
    ),
  ).toBe("Agent");
});
