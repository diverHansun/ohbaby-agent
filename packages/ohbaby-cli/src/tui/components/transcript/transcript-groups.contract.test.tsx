import { EventEmitter } from "node:events";
import { stripVTControlCharacters } from "node:util";
import { Terminal } from "@xterm/headless";
import { render, Text } from "ink";
import type { UiMessage, UiMessagePart } from "ohbaby-sdk";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderExitTranscript } from "../../exit-transcript.js";
import { AppShell } from "../../layout/app-shell.js";
import type { TuiRuntimeStatus } from "../../store/snapshot.js";
import {
  advanceTranscriptCommit,
  type TranscriptCommitState,
} from "../../store/transcript.js";
import { ThemeProvider } from "../../theme/index.js";
import * as messageRows from "../message/message-row.js";
import { TranscriptViewport } from "./transcript-viewport.js";

const CLEAR_SCROLLBACK = "\u001b[3J";
const RUNNING: TuiRuntimeStatus = { kind: "running", runId: "run" };

class Output extends EventEmitter {
  readonly isTTY = true;
  readonly columns = 60;
  readonly rows = 14;
  readonly chunks: string[] = [];
  readonly write = (
    chunk: string,
    callback?: (error?: Error | null) => void,
  ): boolean => {
    this.chunks.push(chunk);
    callback?.();
    return true;
  };
}

class Input extends EventEmitter {
  readonly isTTY = true;
  readonly setEncoding = (): this => this;
  readonly setRawMode = (): this => this;
  readonly resume = (): this => this;
  readonly pause = (): this => this;
  readonly read = (): null => null;
  readonly ref = (): this => this;
  readonly unref = (): this => this;
}

beforeEach(() => {
  vi.stubEnv("OHBABY_TUI_NO_ANIM", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Drives the real store projection and Ink's native-scrollback output. */
function session(): {
  readonly stdout: Output;
  show(
    messages: readonly UiMessage[],
    runtime: TuiRuntimeStatus,
    toolsExpanded?: boolean,
  ): Promise<void>;
  screen(): Promise<string[]>;
  exitTranscript(): string[];
  close(): void;
} {
  const stdout = new Output();
  let state: TranscriptCommitState | undefined;
  const scene = (
    runtime: TuiRuntimeStatus,
    toolsExpanded: boolean,
  ): ReactElement => (
    <ThemeProvider>
      <AppShell>
        <TranscriptViewport
          commandNotices={[]}
          committedItems={state?.committedItems ?? []}
          liveMessage={state?.liveMessage ?? null}
          notices={[]}
          runtime={runtime}
          toolsExpanded={toolsExpanded}
        />
        <Text>{"> input"}</Text>
      </AppShell>
    </ThemeProvider>
  );
  const app = render(scene(RUNNING, false), {
    exitOnCtrlC: false,
    incrementalRendering: true,
    patchConsole: false,
    // SAFETY: these fakes implement the stream subset Ink uses here.
    stdin: new Input() as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
  });
  return {
    stdout,
    async show(messages, runtime, toolsExpanded = false): Promise<void> {
      state = advanceTranscriptCommit(state, messages, runtime);
      app.rerender(scene(runtime, toolsExpanded));
      await app.waitUntilRenderFlush();
    },
    async screen(): Promise<string[]> {
      const term = new Terminal({
        allowProposedApi: true,
        cols: stdout.columns,
        convertEol: true,
        rows: stdout.rows,
        scrollback: 1000,
      });
      await new Promise<void>((resolve) => {
        term.write(stdout.chunks.join(""), resolve);
      });
      const buffer = term.buffer.active;
      const lines = Array.from({ length: buffer.length }, (_, index) =>
        (buffer.getLine(index)?.translateToString(true) ?? "").trim(),
      );
      term.dispose();
      return lines.slice(0, lines.indexOf("> input") + 1);
    },
    exitTranscript(): string[] {
      return stripVTControlCharacters(
        renderExitTranscript(
          {
            committedItems: state?.committedItems ?? [],
            liveMessage: state?.liveMessage ?? null,
            toolsExpanded: false,
          },
          stdout.columns,
        ),
      )
        .split("\n")
        .map((line) => line.trim());
    },
    close: (): void => {
      app.unmount();
    },
  };
}

const user = message("u", [{ type: "text", text: "Fix it" }], { role: "user" });
const steps: readonly (readonly UiMessagePart[])[] = [
  [{ type: "text", text: "Looking." }, ...tool("r1", "read", "a.ts")],
  [...tool("g1", "grep", "emit"), ...tool("r2", "read", "b.ts")],
  tool("r3", "read", "c.ts"),
  tool("b1", "bash", "pnpm test"),
  tool("r4", "read", "d.ts"),
  tool("r5", "read", "e.ts"),
  [{ type: "text", text: "All done." }],
];

it("writes a whole turn into scrollback once, with its lookups grouped", async () => {
  const view = session();
  try {
    let done: UiMessage[] = [user];
    await view.show(done, RUNNING);
    for (const [index, parts] of steps.entries()) {
      const id = `step-${String(index)}`;
      const running = parts.flatMap((part): UiMessagePart[] =>
        part.type === "tool-call"
          ? [{ ...part, call: { ...part.call, status: "running" } }]
          : part.type === "tool-result"
            ? []
            : [part],
      );
      await view.show(
        [...done, message(id, running, { status: "streaming" })],
        RUNNING,
      );
      done = [...done, message(id, parts)];
      await view.show(done, RUNNING);
      if (index === 2) {
        expect(await view.screen()).toEqual([
          "│ Fix it",
          "",
          "Looking.",
          "",
          "● Reading 3 files, searching 1 pattern",
          "",
          "> input",
        ]);
      }
    }
    await view.show(done, { kind: "idle" });
    expect(view.stdout.chunks.join("")).not.toContain(CLEAR_SCROLLBACK);
    const screen = await view.screen();
    expect(screen).toEqual([
      "│ Fix it",
      "",
      "Looking.",
      "",
      "✓ Read 3 files, searched 1 pattern",
      "✓ Bash pnpm test",
      "ok",
      "✓ Read 2 files",
      "",
      "All done.",
      "",
      "> input",
    ]);
    expect(view.exitTranscript().join("\n").trim()).toBe(
      screen.slice(0, -1).join("\n").trim(),
    );
  } finally {
    view.close();
  }
});

it("shows every call under Ctrl+O and folds them back, replaying once each", async () => {
  const view = session();
  const messages = [
    user,
    message("a", tool("r1", "read", "a.ts")),
    message("b", tool("r2", "read", "b.ts")),
  ];
  try {
    await view.show(messages, { kind: "idle" });
    const folded = await view.screen();
    expect(folded).toContain("✓ Read 2 files");
    await view.show(messages, { kind: "idle" }, true);
    const expanded = await view.screen();
    expect(expanded).toContain("✓ Read a.ts");
    expect(expanded).toContain("✓ Read b.ts");
    expect(expanded).not.toContain("✓ Read 2 files");
    await view.show(messages, { kind: "idle" });
    expect(await view.screen()).toEqual(folded);
    expect(view.stdout.chunks.join("").split(CLEAR_SCROLLBACK)).toHaveLength(3);
  } finally {
    view.close();
  }
});

it("does not render finished rows again while text streams", async () => {
  const view = session();
  const history = [
    user,
    ...steps
      .slice(0, 6)
      .map((parts, index) => message(`s${String(index)}`, parts)),
  ];
  const streaming = (text: string): UiMessage[] => [
    ...history,
    message("live", [{ type: "text", text }], { status: "streaming" }),
  ];
  try {
    await view.show(streaming("a"), RUNNING);
    const parts = vi.spyOn(messageRows, "renderMessageParts");
    const groups = vi.spyOn(messageRows, "renderToolGroupParts");
    await view.show(streaming("a b"), RUNNING);
    await view.show(streaming("a b c"), RUNNING);
    expect(groups).not.toHaveBeenCalled();
    expect(new Set(parts.mock.calls.map(([source]) => source.id))).toEqual(
      new Set(["live"]),
    );
  } finally {
    view.close();
  }
});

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

function tool(id: string, name: string, subject: string): UiMessagePart[] {
  const input = { [name === "bash" ? "command" : "path"]: subject };
  return [
    { type: "tool-call", call: { id, name, input, status: "completed" } },
    { type: "tool-result", result: { callId: id, output: "ok" } },
  ];
}
