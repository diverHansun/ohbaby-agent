import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import type { TuiRuntimeStatus } from "./snapshot.js";
import {
  layoutCommittedItems,
  layoutTranscript,
  type TranscriptLayout,
} from "./transcript-layout.js";
import {
  advanceTranscriptCommit,
  type TranscriptCommitState,
  type TranscriptItem,
} from "./transcript.js";

const RUNNING: TuiRuntimeStatus = { kind: "running", runId: "run" };
const IDLE: TuiRuntimeStatus = { kind: "idle" };

describe("lookup groups", () => {
  it("joins lookups across messages and leaves other content alone", () => {
    const view = settled([
      message("user", [text("go")], { role: "user" }),
      message("a", [text("Looking."), ...tool("r1", "read")]),
      message("b", [reasoning(), ...tool("g1", "grep")]),
      message("c", [...tool("r2", "read"), ...tool("b1", "bash")]),
      message("d", tool("w1", "web_fetch")),
      message("e", [text("Done.")]),
    ]);
    expect(outline(view)).toEqual([
      "go",
      "",
      "Looking.",
      "",
      "[r1 g1 r2]",
      "b1",
      "w1",
      "",
      "Done.",
      "",
    ]);
  });

  it.each([
    ["text", message("x", [text("Hm.")])],
    ["another tool", message("x", tool("b", "bash"))],
    ["a user message", message("x", [text("wait")], { role: "user" })],
    ["a cut-off note", message("x", [], { outputLimit: "no_text" })],
    ["an unsaved thought", message("x", [reasoning("failed")])],
  ])("ends a group at %s", (_name, between) => {
    const view = settled([
      message("a", [...tool("r1", "read"), ...tool("r2", "read")]),
      between,
      message("b", [...tool("r3", "read"), ...tool("r4", "read")]),
    ]);
    expect(outline(view).filter((row) => row.startsWith("["))).toEqual([
      "[r1 r2]",
      "[r3 r4]",
    ]);
  });

  it("ends a group at another run and at a turn's end line", () => {
    const reads = (id: string, runId: string): UiMessage =>
      message(id, tool(id, "read"), { runId });
    expect(outline(settled([reads("a", "one"), reads("b", "two")]))).toEqual([
      "a",
      "b",
      "",
    ]);
    const items = [item(reads("a", "run")), endLine(), item(reads("b", "run"))];
    expect(outline(lay(items, null, IDLE))).toEqual([
      "a",
      "",
      "end",
      "",
      "b",
      "",
    ]);
  });

  it("does not let messages that draw nothing end a group or add blank rows", () => {
    const view = settled([
      message("a", tool("r1", "read")),
      message("b", [reasoning(), text("  \n")]),
      message("c", tool("r2", "read")),
    ]);
    expect(outline(view)).toEqual(["[r1 r2]", ""]);
  });

  it("keeps a call with its result when results come after other calls", () => {
    const [read, readResult] = tool("r", "read");
    const [bash, bashResult] = tool("b", "bash");
    const view = settled([message("a", [read, bash, readResult, bashResult])]);
    expect(view.committed.map(({ message: { parts } }) => parts)).toEqual([
      [read, readResult],
      [bash, bashResult],
    ]);
  });

  it("shows a message's cut-off note once, after its lookups", () => {
    const view = settled([
      message(
        "a",
        [text("One"), ...tool("r1", "read"), ...tool("r2", "read")],
        {
          outputLimit: "tool_calls",
        },
      ),
    ]);
    expect(
      view.committed.map(({ message: { outputLimit } }) => outputLimit),
    ).toEqual([undefined, undefined, "tool_calls"]);
  });

  it("shows the calls themselves while no kind of lookup repeats", () => {
    const parts = [
      ...tool("l1", "list"),
      ...tool("r1", "read"),
      ...tool("g1", "glob"),
    ];
    expect(outline(settled([message("a", parts)]))).toEqual([
      "l1",
      "r1",
      "g1",
      "",
    ]);
    // Both search tools count as searches, so this group does repeat one.
    expect(
      outline(settled([message("a", [...parts, ...tool("g2", "grep")])])),
    ).toEqual(["[l1 r1 g1 g2]", ""]);
  });

  it("puts a blank row between tools and text of one message", () => {
    const parts = [
      text("Before."),
      ...tool("b1", "bash"),
      ...tool("b2", "bash"),
      text("After."),
    ];
    const rowsShown = ["Before.", "", "b1 + b2", "", "After.", ""];
    const messages = [message("a", parts)];
    expect(outline(settled(messages))).toEqual(rowsShown);
    expect(outline(lay(messages.map(item), null, IDLE, true))).toEqual(
      rowsShown,
    );
  });

  it("shows every call when expanded, still without blank rows between tools", () => {
    const messages = [
      message("a", tool("r1", "read")),
      message("b", tool("r2", "read")),
      message("c", [text("Done.")]),
    ];
    expect(outline(lay(messages.map(item), null, IDLE, true))).toEqual([
      "r1",
      "r2",
      "",
      "Done.",
      "",
    ]);
  });

  it("reuses message objects, so finished rows are not rendered again", () => {
    const messages = [
      message("a", [text("Looking."), ...tool("r1", "read")]),
      message("b", tool("r2", "read")),
      message("c", [text("Done.")]),
    ];
    const first = settled(messages);
    const second = settled([...messages, message("d", [text("More.")])]);
    first.committed.forEach(({ message: shown }, index) => {
      expect(second.committed[index].message).toBe(shown);
    });
  });
});

describe("live rows", () => {
  const read = (id: string): TranscriptItem =>
    item(message(id, tool(id, "read")));

  it("holds the run's trailing group back until something else follows", () => {
    const items = [read("r1"), read("r2")];
    const between = lay(items, null, RUNNING);
    expect(outline(between)).toEqual([]);
    expect(live(between)).toEqual(["[r1 r2]"]);
    expect(between.live[0].toolGroup).toBe("open");

    const next = message("m", call("r3", "read"), { status: "streaming" });
    const reading = lay(items, next, RUNNING);
    expect(outline(reading)).toEqual([]);
    expect(live(reading)).toEqual(["[r1 r2 r3]"]);

    const writing = lay(
      items,
      message("m", [text("So")], { status: "streaming" }),
      RUNNING,
    );
    expect(outline(writing)).toEqual(["[r1 r2]", ""]);
    expect(writing.committed[0].toolGroup).toBe("closed");
    expect(live(writing)).toEqual(["So"]);
  });

  it("settles the group when the run ends or another one is running", () => {
    const items = [read("r1"), read("r2")];
    expect(outline(lay(items, null, IDLE))).toEqual(["[r1 r2]", ""]);
    expect(
      outline(lay(items, null, { kind: "running", runId: "command" })),
    ).toEqual(["[r1 r2]", ""]);
  });

  it("owes the blank row under a trailing tool until what follows is known", () => {
    const items = [item(message("a", tool("b1", "bash")))];
    const waiting = lay(items, null, RUNNING);
    expect(rows(waiting)).toEqual(["b1"]);
    expect(waiting.trailingGap).toBe(true);
    const tooling = lay(items, message("m", call("b2", "bash")), RUNNING);
    expect(rows(tooling)).toEqual(["b1"]);
    expect(tooling.trailingGap).toBe(false);
    const writing = lay(items, message("m", [text("So")]), RUNNING);
    expect(rows(writing)).toEqual(["b1", ""]);
    expect(writing.trailingGap).toBe(false);
  });

  it("only ever appends to the committed rows through a whole turn", () => {
    const user = message("u", [text("go")], { role: "user" });
    const steps: UiMessagePart[][] = [
      [reasoning(), text("Looking."), ...tool("r1", "read")],
      [...tool("g1", "grep"), ...tool("r2", "read")],
      [reasoning(), ...tool("r3", "read")],
      tool("b1", "bash"),
      [...tool("r4", "read"), ...tool("e1", "edit")],
      tool("r5", "read"),
      tool("r6", "read"),
      [text("All done.")],
    ];
    let state: TranscriptCommitState | undefined;
    let shown: readonly string[] = [];
    let done: UiMessage[] = [user];
    const advance = (
      messages: UiMessage[],
      runtime: TuiRuntimeStatus,
    ): void => {
      state = advanceTranscriptCommit(state, messages, runtime);
      const next = rows(lay(state.committedItems, state.liveMessage, runtime));
      expect(next.slice(0, shown.length)).toEqual(shown);
      shown = next;
    };
    advance(done, RUNNING);
    steps.forEach((parts, index) => {
      const id = `step-${String(index)}`;
      const seen: UiMessagePart[] = [];
      advance([...done, message(id, [], { status: "streaming" })], RUNNING);
      for (const part of parts) {
        // A call is first drawn while it runs, then with its result.
        if (part.type === "tool-call")
          advance(
            [
              ...done,
              message(id, [...seen, ...call(part.call.id, part.call.name)], {
                status: "streaming",
              }),
            ],
            RUNNING,
          );
        seen.push(part);
        if (part.type === "tool-call") continue;
        advance(
          [...done, message(id, [...seen], { status: "streaming" })],
          RUNNING,
        );
      }
      done = [...done, message(id, parts)];
      advance(done, RUNNING);
    });
    advance(done, IDLE);
    expect(shown).toEqual([
      "go",
      "",
      "Looking.",
      "",
      "[r1 g1 r2 r3]",
      "b1",
      "r4",
      "e1",
      "[r5 r6]",
      "",
      "All done.",
      "",
    ]);
  });
});

function lay(
  items: readonly TranscriptItem[],
  liveMessage: UiMessage | null,
  runtime: TuiRuntimeStatus,
  expanded = false,
): TranscriptLayout {
  return layoutTranscript(
    layoutCommittedItems(items, expanded),
    liveMessage,
    runtime,
  );
}

function settled(messages: readonly UiMessage[]): TranscriptLayout {
  return lay(messages.map(item), null, IDLE);
}

/** Rows as they are written: one per item, "" for a blank row. */
function rows(view: TranscriptLayout): string[] {
  return view.committed.flatMap((entry) => [
    label(entry),
    ...(entry.spacing ? [""] : []),
  ]);
}

/** `rows`, plus the blank row still owed below them. */
function outline(view: TranscriptLayout): string[] {
  return [...rows(view), ...(view.trailingGap ? [""] : [])];
}

function live(view: TranscriptLayout): string[] {
  return view.live.map(label);
}

function label(entry: TranscriptItem): string {
  if (entry.turnCompletion) return "end";
  const names = entry.message.parts.flatMap((part) =>
    part.type === "tool-call"
      ? [part.call.id]
      : part.type === "text"
        ? [part.text]
        : [],
  );
  return entry.toolGroup ? `[${names.join(" ")}]` : names.join(" + ");
}

function item(source: UiMessage): TranscriptItem {
  return {
    id: source.id,
    messageId: source.id,
    message: source,
    spacing: true,
  };
}

function endLine(): TranscriptItem {
  const timing = { id: "run", endedAt: "2026-12-26T00:00:00.000Z" };
  return {
    ...item(message("end", [], { role: "system" })),
    turnCompletion: {
      runId: "run",
      trigger: "user",
      timing: { ...timing, recovered: false },
    },
  };
}

function message(
  id: string,
  parts: readonly UiMessagePart[],
  extra: Partial<UiMessage> = {},
): UiMessage {
  return {
    id,
    role: "assistant",
    runId: "run",
    status: "completed",
    createdAt: "2026-12-26T00:00:00.000Z",
    parts,
    ...extra,
  };
}

function text(value: string): UiMessagePart {
  return { type: "text", text: value };
}

function reasoning(saveState?: "failed"): UiMessagePart {
  return { type: "reasoning", text: "Hm", ...(saveState ? { saveState } : {}) };
}

function call(id: string, name: string): UiMessagePart[] {
  return [
    { type: "tool-call", call: { id, name, input: {}, status: "running" } },
  ];
}

function tool(id: string, name: string): UiMessagePart[] {
  return [
    { type: "tool-call", call: { id, name, input: {}, status: "completed" } },
    { type: "tool-result", result: { callId: id, output: "ok" } },
  ];
}
