import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import type { CoreAPI, UiPromptSubmission } from "ohbaby-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prompt, type PromptProps } from "./index.js";
import { LayoutProvider } from "../../layout/context.js";
import { computeLayoutMetrics } from "../../layout/metrics.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 30));
const layout = computeLayoutMetrics({ columns: 80, rows: 24 });
const catalog = { version: "v", commands: [] };

function view(props: Partial<PromptProps>, client: CoreAPI) {
  return (
    <LayoutProvider value={layout}>
      <Prompt
        activeSessionId="a"
        disabled={false}
        catalog={catalog}
        client={client}
        {...props}
      />
    </LayoutProvider>
  );
}

describe("/upload in the prompt", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ohbaby-upload-ui-"));
    writeFileSync(join(dir, "a b.png"), PNG);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function attach(app: ReturnType<typeof render>): Promise<void> {
    app.stdin.write(`/upload "${join(dir, "a b.png")}"`);
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain("1 image: a b.png");
    });
  }

  it("sends attached images without text, then clears them", async () => {
    const submit = vi.fn().mockResolvedValue({ sessionId: "a" });
    const app = render(
      view({}, { submitPromptAccepted: submit } as unknown as CoreAPI),
    );
    await tick();
    await attach(app);
    app.stdin.write("\r");
    await tick();
    expect(submit).toHaveBeenCalledWith(
      "",
      expect.objectContaining({
        images: [
          {
            name: "a b.png",
            mimeType: "image/png",
            data: PNG.toString("base64"),
          },
        ],
      }),
    );
    expect(app.lastFrame()).not.toContain("image");
    app.unmount();
  });

  it("keeps images after a rejected send and sends them with text next", async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new Error("queue full"))
      .mockResolvedValue({ sessionId: "a" });
    const submitPrompt = vi.fn(
      (
        text: string,
        _reasoning?: unknown,
        _source?: unknown,
        _model?: string,
        images?: readonly unknown[],
      ) => submit(text, { images }) as Promise<never>,
    );
    const app = render(
      view({ submitPrompt }, {
        submitPromptAccepted: submit,
      } as unknown as CoreAPI),
    );
    await tick();
    await attach(app);
    app.stdin.write("\r");
    await tick();
    expect(app.lastFrame()).toContain("queue full");
    expect(app.lastFrame()).toContain("1 image: a b.png");
    app.stdin.write("look");
    await tick();
    app.stdin.write("\r");
    await tick();
    expect(submit).toHaveBeenLastCalledWith("look", {
      images: [expect.objectContaining({ name: "a b.png" })],
    });
    expect(app.lastFrame()).not.toContain("1 image");
    app.unmount();
  });

  it("keeps images with their own draft when switching sessions", async () => {
    const submit = vi.fn().mockResolvedValue({ sessionId: "b" });
    const client = { submitPromptAccepted: submit } as unknown as CoreAPI;
    const app = render(view({}, client));
    await tick();
    await attach(app);
    app.rerender(view({ activeSessionId: "b" }, client));
    await tick();
    expect(app.lastFrame()).not.toContain("image");
    app.stdin.write("text only");
    await tick();
    app.stdin.write("\r");
    await tick();
    const options = submit.mock.calls.at(-1)?.[1] as object;
    expect(submit.mock.calls.at(-1)?.[0]).toBe("text only");
    expect(options).not.toHaveProperty("images");
    app.rerender(view({ activeSessionId: null }, client));
    await tick();
    expect(app.lastFrame()).not.toContain("image");
    app.rerender(view({ activeSessionId: "a" }, client));
    await tick();
    expect(app.lastFrame()).toContain("1 image: a b.png");
    app.unmount();
  });

  it("shows a failed file and attaches nothing", async () => {
    const app = render(view({}, {} as CoreAPI));
    await tick();
    app.stdin.write(`/upload ${join(dir, "missing.png")}`);
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain("Cannot read image");
    });
    expect(app.lastFrame()).not.toContain("1 image");
    app.unmount();
  });

  it("reopens a retained image-only prompt with its names and retries it", async () => {
    const prompt = {
      promptId: "p",
      text: "",
      imageNames: ["a b.png"],
      status: "retained",
      sessionId: "a",
    } as unknown as UiPromptSubmission;
    const lease = {
      prompt,
      editLeaseId: "lease",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const client = {
      acquirePromptEditLease: vi.fn().mockResolvedValue(lease),
      renewPromptEditLease: vi.fn().mockResolvedValue(lease),
      releasePromptEditLease: vi.fn().mockResolvedValue(undefined),
      resubmitRetainedPrompt: vi.fn().mockResolvedValue(undefined),
    } as unknown as CoreAPI;
    const app = render(view({ queuedPrompts: [prompt] }, client));
    await tick();
    expect(app.lastFrame()).toContain("1 image: a b.png");
    app.stdin.write("\u001b[1;3A");
    await tick();
    app.stdin.write("\r");
    await tick();
    expect(app.lastFrame()).toContain("Enter send");
    app.stdin.write("\r");
    await tick();
    expect(client.resubmitRetainedPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ promptId: "p", text: "" }),
    );
    app.unmount();
  });
});
