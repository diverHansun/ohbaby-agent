import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { render } from "ink-testing-library";
import type { LLMClientInstance } from "ohbaby-agent";
import { expect, it, vi } from "vitest";
import { OhbabyTerminalApp } from "./app.js";

const image = {
  name: "original.png",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};

// Only the first user turn writes. Title generation and the replacement just reply.
function model(): LLMClientInstance<null> {
  let written = false;
  return {
    provider: {
      id: "fixture",
      kind: "openai-compatible",
      client: null,
      isAbortError: () => false,
      streamResponse(
        request,
      ): ReturnType<LLMClientInstance<null>["provider"]["streamResponse"]> {
        const write =
          !written &&
          !JSON.stringify(request.messages).includes(
            "Write a short conversation title",
          );
        if (write) written = true;
        const event = write
          ? {
              finishReason: "tool_calls" as const,
              toolCallDeltas: [
                {
                  index: 0,
                  id: "write-note",
                  name: "write",
                  argumentsDelta: JSON.stringify({
                    file_path: "note.txt",
                    content: "changed",
                  }),
                },
              ],
            }
          : {
              textDelta: JSON.stringify(request.messages).includes(
                "Web replacement",
              )
                ? "Replacement reply"
                : "Finished writing",
              finishReason: "stop" as const,
            };
        return Promise.resolve(
          (async function* (): AsyncGenerator<typeof event, void, unknown> {
            yield await Promise.resolve(event);
          })(),
        );
      },
    },
    config: {
      provider: "fixture",
      model: "fixture",
      modelProfiles: [
        {
          model: "fixture",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
      apiKeyEnv: "FIXTURE_UNUSED",
      baseUrl: "https://example.invalid",
      interfaceProvider: "openai-compatible",
      temperature: 0,
      maxTokens: 128,
    },
  };
}

it.each(["TUI", "Web"])(
  "undoes a first-turn %s file rewind from the TUI without submitting a prompt",
  async (surface) => {
    // eslint-disable-next-line no-restricted-syntax -- Exercise the real persistent backend, file recorder and session event stream.
    const backend = await import("ohbaby-agent");
    const workdir = await realpath(
      await mkdtemp(join(tmpdir(), "tui-rewind-")),
    );
    vi.stubEnv("OHBABY_HOME", join(workdir, "home"));
    vi.stubEnv("OHBABY_TUI_NO_ANIM", "1");
    const client = backend.createPersistentUiBackendClient({
      dbPath: join(workdir, "agent.db"),
      workdir,
      enableSnapshots: false,
      llmClient: model(),
    });
    let app: ReturnType<typeof render> | undefined;
    try {
      const { id: sessionId } = await client.createSession();
      const file = join(workdir, "note.txt");
      await writeFile(file, "before");
      await client.setPermission({ sessionId, level: "full-access" });
      const { prompt } = await client.submitPromptAndWait("", {
        sessionId,
        images: [image],
      });
      expect(await readFile(file, "utf8")).toBe("changed");
      const target = { sessionId, promptId: prompt.promptId };
      if (surface === "Web") {
        const { planHash } = await client.previewRewind(target);
        const result = await client.rewindSession({
          ...target,
          files: "restore",
          planHash,
          text: "Web replacement",
        });
        if (!result.prompt) throw new Error("Replacement not admitted");
        await client.waitForPrompt(result.prompt.promptId);
      }
      const submit = vi.spyOn(client, "submitPromptAccepted");
      const rewind = vi.spyOn(client, "rewindSession");
      const undo = vi.spyOn(client, "undoRewind");
      const check = vi.spyOn(client, "checkUndoRewind");
      app = render(
        <OhbabyTerminalApp
          fullscreen
          client={client}
          subscribeEvents={client.subscribeEvents}
          pendingPromptWorkspace={workdir}
        />,
      );
      const terminal = app;
      const visible = (text: string): Promise<void> =>
        vi.waitFor(() => {
          expect(terminal.lastFrame()).toContain(text);
        });
      async function press(key: string): Promise<void> {
        terminal.stdin.write(key);
        await new Promise((resolve) => setTimeout(resolve, 35));
      }
      async function open(): Promise<void> {
        await press("/rewind");
        await press("\r");
        await visible("Rewind to…");
      }
      await visible(
        surface === "Web" ? "Replacement reply" : "Finished writing",
      );
      if (surface === "TUI") {
        await writeFile(
          join(workdir, "stale.png"),
          Buffer.from(image.data, "base64"),
        );
        await press(`/upload "${join(workdir, "stale.png")}"`);
        await press("\r");
        await visible("1 image: stale.png");
        await open();
        await press("\r");
        await visible("1 file was changed");
        await press("\r");
        await visible("Also rewind file changes? (y/N)");
        await press("y");
        await visible("1 image: original.png");
        expect(terminal.lastFrame()).not.toContain("stale.png");
        expect(rewind).toHaveBeenCalledWith({
          ...target,
          files: "restore",
          planHash: expect.any(String) as unknown,
        });
        await open();
        await visible("Undo revert");
        expect(terminal.lastFrame()).not.toContain("Nothing to rewind");
        await press("\u001B");
        await writeFile(file, "manual edit");
        await open();
        await vi.waitFor(() => {
          expect(check).toHaveBeenCalledTimes(2);
        });
        await visible("Nothing to rewind yet.");
        expect(terminal.lastFrame()).not.toContain("Undo revert");
        await press("\u001B");
        await writeFile(file, "before");
      }
      expect(await readFile(file, "utf8")).toBe("before");
      await open();
      await visible("Undo revert");
      if (surface === "Web") await press("\u001B[A");
      await press("\r");
      await vi.waitFor(() => {
        expect(undo).toHaveBeenCalledWith({ sessionId, revision: 1 });
      });
      await vi.waitFor(async () => {
        expect(await readFile(file, "utf8")).toBe("changed");
      });
      await visible("Finished writing");
      expect(terminal.lastFrame()).not.toContain("Web replacement");
      expect(terminal.lastFrame()).not.toContain("Replacement reply");
      expect(
        (await client.getSessionView?.({ sessionId }))?.prompts.map(
          (p) => p.promptId,
        ),
      ).toEqual([prompt.promptId]);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      app?.unmount();
      app?.cleanup();
      await client.dispose();
      backend.closePersistentUiBackendDatabase();
      vi.unstubAllEnvs();
      await rm(workdir, { recursive: true, force: true });
    }
  },
);
