import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInProcessUiBackendClient } from "ohbaby-agent";
import { OhbabyTerminalApp } from "ohbaby-cli";
import type { TerminalClient } from "../../../packages/ohbaby-cli/src/tui/store/snapshot.js";
import {
  createFakeLLMClient,
  createSequentialFakeLLMClient,
  flush,
  promptIsReady,
  promptLine,
  waitForFrame,
  writeToolCallEvent,
} from "./helpers.js";

vi.mock("../../../packages/ohbaby-cli/src/tui/pending-prompts.js", () => ({
  createPendingPromptStorage: () => ({
    read: () => [],
    write: () => undefined,
  }),
}));

const cleanupDirectories: string[] = [];

afterEach(async () => {
  for (const directory of cleanupDirectories.splice(0)) {
    await rm(directory, { force: true, recursive: true });
  }
  vi.restoreAllMocks();
});

async function tempWorkspace(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(process.cwd(), `.tmp-${prefix}-`));
  cleanupDirectories.push(directory);
  return directory;
}

describe("TUI main chain with real in-process backend", () => {
  it("submits a prompt, clears input immediately, and renders streaming text once", async () => {
    const client = createInProcessUiBackendClient({
      llmClient: createFakeLLMClient([
        { textDelta: "Hello" },
        { textDelta: " world", finishReason: "stop" },
      ]),
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("hello");
    await waitForFrame(app, (frame) => promptLine(frame).includes("hello"));
    app.stdin.write("\r");

    await waitForFrame(app, promptIsReady);
    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("Hello world"),
    );

    expect(frame).not.toContain("██╔═══██╗"); // Empty-state logo is gone; the project path may contain ohbaby.
    expect(frame).not.toContain("Hellolo");
    expect(frame).toContain("Auto · Ask for approval");
    expect(await client.getSelectedSessionId()).toBe("session_1");
    expect(frame).not.toContain("session_1");
    app.unmount();
  });

  it("renders tool permission flow and accepts another prompt after allow_once", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-permission");
    const requests: import("ohbaby-llm").InterfaceProviderRequest[] = [];
    const realClient = createInProcessUiBackendClient({
      llmClient: createSequentialFakeLLMClient(
        [
          [
            writeToolCallEvent({
              callId: "call_write",
              content: "allowed",
              filePath: ".env.allowed",
            }),
          ],
          [{ textDelta: "Permission complete.", finishReason: "stop" }],
          [{ textDelta: "Second prompt works.", finishReason: "stop" }],
        ],
        requests,
      ),
      workdir,
    });
    const client: TerminalClient = {
      ...realClient,
      submitPromptAccepted: vi.fn(
        realClient.submitPromptAccepted.bind(realClient),
      ),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("write file");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Permission:"));

    app.stdin.write("busy submit");
    await flush();
    expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);

    app.stdin.write("\r");

    const completedFrame = await waitForFrame(app, (frame) =>
      frame.includes("Permission complete."),
    );
    expect(completedFrame).toContain("Write .env.allowed");
    expect(completedFrame).not.toContain("tool write");
    expect(completedFrame).not.toContain("tool result");
    expect(completedFrame).not.toContain("result hidden");
    expect(completedFrame).toContain("Auto · Ask for approval");
    expect(await client.getSelectedSessionId()).toBe("session_1");
    expect(completedFrame).not.toContain("session_1");

    app.stdin.write("again");
    app.stdin.write("\r");
    const secondFrame = await waitForFrame(app, (frame) =>
      frame.includes("Second prompt works."),
    );

    expect(secondFrame).toContain("Auto · Ask for approval");
    expect(await client.getSelectedSessionId()).toBe("session_1");
    expect(secondFrame).not.toContain("session_1");
    expect(client.submitPromptAccepted).toHaveBeenCalledTimes(2);
    app.unmount();
  });

  it("projects a real Write through permission, execution, snapshot and Ctrl+O without changing its content", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-tool-detail");
    const content = Array.from(
      { length: 30 },
      (_, index) => `SOURCE-LINE-${String(index + 1)}`,
    ).join("\n");
    const client = createInProcessUiBackendClient({
      workdir,
      llmClient: createSequentialFakeLLMClient([
        [
          writeToolCallEvent({
            callId: "detail-write",
            content,
            filePath: ".env.detail",
          }),
        ],
        [{ textDelta: "Write detail complete.", finishReason: "stop" }],
      ]),
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    try {
      await waitForFrame(app, promptIsReady);
      app.stdin.write("create detail file");
      app.stdin.write("\r");
      await waitForFrame(app, (frame) => frame.includes("Permission:"));
      app.stdin.write("\r");
      const compact = await waitForFrame(app, (frame) =>
        frame.includes("Write detail complete."),
      );
      expect(compact).toContain("SOURCE-LINE-1");
      expect(compact).not.toContain("SOURCE-LINE-30");
      expect(compact).not.toContain("@@");
      const sessionId = await client.getSelectedSessionId();
      expect(sessionId).not.toBeNull();
      if (!sessionId) throw new Error("Missing session");
      const view = await client.getSessionView({ sessionId });
      const result = view.session.messages
        .flatMap((message) => message.parts)
        .find(
          (part) =>
            part.type === "tool-result" &&
            part.result.callId === "detail-write",
        );
      expect(
        result?.type === "tool-result" ? result.result.details : undefined,
      ).toMatchObject({ kind: "mutation", created: true });
      app.stdin.write("draft stays");
      app.stdin.write("\u000f");
      const expanded = await waitForFrame(app, (frame) =>
        frame.includes("SOURCE-LINE-30"),
      );
      expect(expanded).toContain("draft stays");
      expect(expanded).not.toContain("@@");
      app.stdin.write("\u000f");
      await waitForFrame(
        app,
        (frame) =>
          !frame.includes("SOURCE-LINE-30") && frame.includes("SOURCE-LINE-1"),
      );
      expect(await readFile(join(workdir, ".env.detail"), "utf8")).toBe(
        content,
      );
    } finally {
      app.unmount();
    }
  });

  it("aborts a pending permission run with Ctrl+C and can submit again", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-abort");
    await mkdir(join(workdir, "src"));
    const realClient = createInProcessUiBackendClient({
      llmClient: createSequentialFakeLLMClient([
        [
          writeToolCallEvent({
            callId: "call_abort",
            content: "nope",
            filePath: "src/.env.aborted",
          }),
        ],
        [{ textDelta: "After abort works.", finishReason: "stop" }],
      ]),
      workdir,
    });
    const app = render(
      <OhbabyTerminalApp
        client={realClient}
        subscribeEvents={realClient.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("abort this");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("Permission:") && frame.includes("Ctrl+C stop"),
    );
    app.stdin.write("\u0003");
    const abortedFrame = await waitForFrame(
      app,
      (frame) =>
        frame.includes("Stopped · Total") && !frame.includes("Permission:"),
    );
    expect(abortedFrame).not.toContain("Interrupted");
    expect(abortedFrame).not.toContain("error: run aborted");
    expect(abortedFrame).not.toContain("status: error");

    app.stdin.write("continue");
    app.stdin.write("\r");
    const recoveredFrame = await waitForFrame(app, (frame) =>
      frame.includes("After abort works."),
    );

    expect(recoveredFrame).toContain("Auto · Ask for approval");
    expect(await realClient.getSelectedSessionId()).toBe("session_1");
    expect(recoveredFrame).not.toContain("session_1");
    expect(recoveredFrame).not.toContain("Permission:");
    app.unmount();
  });

  it("uses Shift+Tab for execution mode and the /permission card for level", async () => {
    const client = createInProcessUiBackendClient({
      llmClient: createFakeLLMClient([]),
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) =>
      frame.includes("Auto · Ask for approval"),
    );
    app.stdin.write("\u001B[Z");
    await waitForFrame(app, (frame) =>
      frame.includes("Plan · Ask for approval"),
    );
    app.stdin.write("\u001B[Z");
    await waitForFrame(app, (frame) =>
      frame.includes("Auto · Ask for approval"),
    );
    app.stdin.write("/permission");
    app.stdin.write("\r");
    await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("Permission: Permission level"),
    );
    await flush();
    app.stdin.write("3");
    await waitForFrame(app, (frame) => frame.includes("> 3. Full access"));
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) =>
        frame.includes("Allow full access for this chat?") &&
        frame.includes("outside workspaces"),
    );
    app.stdin.write("\r");
    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("Auto · Full access"),
    );

    expect(frame).toContain("Auto · Full access");
    app.stdin.write("\u001B[Z");
    await waitForFrame(app, (current) =>
      current.includes("Plan · Full access"),
    );
    expect(frame).not.toContain("status: idle");
    app.unmount();
  });

  it("executes slash commands from the TUI in plan mode", async () => {
    const client = createInProcessUiBackendClient({
      llmClient: createFakeLLMClient([]),
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("\u001B[Z");
    await waitForFrame(app, (frame) =>
      frame.includes("Plan · Ask for approval"),
    );

    app.stdin.write("/status");
    app.stdin.write("\r");
    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Status") &&
        nextFrame.includes("esc") &&
        nextFrame.includes("Runtime") &&
        nextFrame.includes("idle") &&
        !nextFrame.includes("Unknown command"),
    );

    expect(frame).toContain("Plan · Ask for approval");
    expect(frame).toMatch(/Mode\s+Plan/);
    expect(frame).toMatch(/Permission\s+Ask for approval/);
    expect(frame).not.toContain("status: idle");

    app.stdin.write("\u001B");
    await waitForFrame(app, promptIsReady);
    app.unmount();
  });

  it("uses default permission approval for write tool calls in plan mode", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-plan-permission");
    const requests: import("ohbaby-llm").InterfaceProviderRequest[] = [];
    const client = createInProcessUiBackendClient({
      llmClient: createSequentialFakeLLMClient(
        [
          [
            writeToolCallEvent({
              callId: "call_write_denied",
              content: "denied",
              filePath: ".env.denied",
            }),
          ],
          [{ textDelta: "Plan write completed.", finishReason: "stop" }],
        ],
        requests,
      ),
      workdir,
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) =>
      frame.includes("Auto · Ask for approval"),
    );
    app.stdin.write("\u001B[Z");
    await waitForFrame(app, (frame) =>
      frame.includes("Plan · Ask for approval"),
    );

    app.stdin.write("try to write");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Permission:"));

    app.stdin.write("\r");

    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("Plan write completed."),
    );

    expect(frame).toContain("Write .env.denied");
    expect(frame).not.toContain("plan mode");
    expect(requests).toHaveLength(2);
    await expect(readFile(join(workdir, ".env.denied"), "utf8")).resolves.toBe(
      "denied",
    );
    app.unmount();
  });

  it("runs write tool calls without permission after full-access is selected", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-full-access");
    const client = createInProcessUiBackendClient({
      llmClient: createSequentialFakeLLMClient([
        [
          writeToolCallEvent({
            callId: "call_write_auto",
            content: "auto edit ok",
            filePath: "auto.txt",
          }),
        ],
        [{ textDelta: "Auto edit wrote the file.", finishReason: "stop" }],
      ]),
      workdir,
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("/permission");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Permission: Permission level"),
    );
    await flush();
    app.stdin.write("3");
    await waitForFrame(app, (frame) => frame.includes("> 3. Full access"));
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Allow full access for this chat?"),
    );
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Auto · Full access"));

    app.stdin.write("write automatically");
    app.stdin.write("\r");
    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("Auto edit wrote the file."),
    );

    expect(frame).toContain("Write auto.txt");
    expect(frame).not.toContain("Permission:");
    await expect(readFile(join(workdir, "auto.txt"), "utf8")).resolves.toBe(
      "auto edit ok",
    );
    await waitForFrame(app, promptIsReady);
    app.stdin.write("/permission");
    app.stdin.write("\r");
    const picker = await waitForFrame(app, (current) =>
      current.includes("Permission: Permission level"),
    );
    expect(picker).not.toContain("Permission level: Permission level");
    app.stdin.write("\u001B");
    await waitForFrame(app, promptIsReady);
    app.unmount();
  });

  it("keeps Auto-review silent while reviewing and runs the call once allowed", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-auto-review");
    const base = createSequentialFakeLLMClient([
      [
        writeToolCallEvent({
          callId: "call_write_reviewed",
          content: "reviewed",
          filePath: ".env.reviewed",
        }),
      ],
      [{ textDelta: "ALLOW", finishReason: "stop" }],
      [{ textDelta: "Reviewed write done.", finishReason: "stop" }],
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reviewStarted = false;
    const client = createInProcessUiBackendClient({
      llmClient: {
        ...base,
        provider: {
          ...base.provider,
          async streamResponse(request) {
            if (request.purpose === "auto-review") {
              reviewStarted = true;
              await gate;
            }
            return base.provider.streamResponse(request);
          },
        },
      },
      workdir,
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        initialPermission={{ level: "auto-review" }}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("write the reviewed file");
    app.stdin.write("\r");
    const reviewing = await waitForFrame(
      app,
      (frame) => reviewStarted && frame.includes("Write .env.reviewed"),
    );
    await flush();
    const held = app.lastFrame() ?? reviewing;
    expect(held).not.toMatch(/reviewing/iu);
    expect(held).not.toContain("Permission:");
    // Nothing sits between the tool title and the prompt while reviewing.
    const titleRow = held
      .split("\n")
      .findIndex((line) => line.includes("Write .env.reviewed"));
    expect(held.split("\n")[titleRow + 1]?.trim() ?? "").toBe("");

    release();
    const done = await waitForFrame(app, (frame) =>
      frame.includes("Reviewed write done."),
    );
    expect(done).not.toMatch(/reviewing/iu);
    await expect(
      readFile(join(workdir, ".env.reviewed"), "utf8"),
    ).resolves.toBe("reviewed");
    app.unmount();
  });

  it("renders submitted user prompt and assistant tool parts in event order", async () => {
    const workdir = await tempWorkspace("ohbaby-cli-transcript-order");
    const client = createInProcessUiBackendClient({
      llmClient: createSequentialFakeLLMClient([
        [
          { textDelta: "Before tool. " },
          writeToolCallEvent({
            callId: "call_write_ordered",
            content: "ordered",
            filePath: "ordered.txt",
          }),
        ],
        [{ textDelta: "After tool.", finishReason: "stop" }],
      ]),
      workdir,
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        initialPermission={{ level: "full-access" }}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, promptIsReady);
    app.stdin.write("Please write ordered file");
    app.stdin.write("\r");
    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("After tool."),
    );
    const userIndex = frame.indexOf("Please write ordered file");
    const beforeIndex = frame.indexOf("Before tool.");
    const toolIndex = frame.indexOf("Write ordered.txt");
    const afterIndex = frame.indexOf("After tool.");

    expect(userIndex).toBeGreaterThanOrEqual(0);
    expect(beforeIndex).toBeGreaterThan(userIndex);
    expect(toolIndex).toBeGreaterThan(beforeIndex);
    expect(afterIndex).toBeGreaterThan(toolIndex);
    expect(frame).not.toContain("tool write");
    expect(frame).not.toContain("tool result");
    app.unmount();
  });
});
