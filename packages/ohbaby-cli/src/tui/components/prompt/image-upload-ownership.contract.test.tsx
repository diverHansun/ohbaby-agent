import { render } from "ink-testing-library";
import type { CoreAPI, UiPromptImage } from "ohbaby-sdk";
import { describe, expect, it, vi, type Mock } from "vitest";
import { Prompt, type PromptProps } from "./index.js";
import { loadUploadImages } from "./image-upload.js";
import { LayoutProvider } from "../../layout/context.js";
import { computeLayoutMetrics } from "../../layout/metrics.js";

vi.mock("./image-upload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./image-upload.js")>()),
  loadUploadImages: vi.fn(),
}));

const load = loadUploadImages as Mock;
const image: UiPromptImage = {
  name: "slow.png",
  mimeType: "image/png",
  data: "QUJD",
};
const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 30));
const layout = computeLayoutMetrics({ columns: 80, rows: 24 });
const catalog = { version: "v", commands: [] };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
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
async function type(app: ReturnType<typeof render>, text: string) {
  app.stdin.write(text);
  await tick();
  app.stdin.write("\r");
  await tick();
}

describe("/upload ownership", () => {
  it("keeps typed text while images load, refuses a second upload, then sends both", async () => {
    load.mockReset();
    const picking = deferred<readonly UiPromptImage[]>();
    load.mockReturnValueOnce(picking.promise);
    const submit = vi.fn().mockResolvedValue({ sessionId: "a" });
    const app = render(
      view({}, { submitPromptAccepted: submit } as unknown as CoreAPI),
    );
    await tick();
    await type(app, "/upload");
    expect(app.lastFrame()).toContain("Attaching images…");
    await type(app, "/upload");
    expect(load).toHaveBeenCalledTimes(1);
    expect(app.lastFrame()).toContain("Already attaching images");
    await type(app, "what is this");
    expect(submit).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain("what is this");
    expect(app.lastFrame()).toContain("Attaching images; draft kept.");
    picking.resolve([image]);
    await tick();
    expect(app.lastFrame()).toContain("1 image: slow.png");
    app.stdin.write("\r");
    await tick();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      "what is this",
      expect.objectContaining({ images: [image] }),
    );
    app.unmount();
  });

  it("replaces attached images and drops late uploads when a joint rewind restores the draft", async () => {
    const picking = deferred<readonly UiPromptImage[]>();
    load
      .mockReset()
      .mockResolvedValueOnce([image])
      .mockReturnValueOnce(picking.promise);
    const submit = vi.fn().mockResolvedValue({ sessionId: "a" });
    const client = { submitPromptAccepted: submit } as unknown as CoreAPI;
    const app = render(view({}, client));
    await tick();
    await type(app, "/upload");
    expect(app.lastFrame()).toContain("slow.png");
    await type(app, "/upload");
    const restored = { ...image, name: "restored.png" };
    app.rerender(
      view({ prefill: { nonce: 1, text: "", images: [restored] } }, client),
    );
    await tick();
    picking.resolve([image]);
    await tick();
    expect(app.lastFrame()).toContain("1 image: restored.png");
    expect(app.lastFrame()).not.toContain("slow.png");
    expect(submit).not.toHaveBeenCalled();
    app.rerender(
      view({ prefill: { nonce: 2, text: "text only", images: [] } }, client),
    );
    await tick();
    expect(app.lastFrame()).not.toContain("restored.png");
    app.stdin.write("\r");
    await tick();
    expect(submit.mock.calls[0]?.[0]).toBe("text only");
    expect(submit.mock.calls[0]?.[1]).not.toHaveProperty("images");
    app.unmount();
  });

  it("puts a late upload in its own draft, not the one on screen", async () => {
    load.mockReset();
    const picking = deferred<readonly UiPromptImage[]>();
    load.mockReturnValueOnce(picking.promise);
    const submit = vi.fn().mockResolvedValue({ sessionId: "b" });
    const client = { submitPromptAccepted: submit } as unknown as CoreAPI;
    const app = render(view({}, client));
    await tick();
    await type(app, "/upload");
    app.rerender(view({ activeSessionId: "b" }, client));
    await tick();
    picking.resolve([image]);
    await tick();
    expect(app.lastFrame()).not.toContain("image");
    // B is not blocked by A's upload and sends no images.
    await type(app, "in b");
    expect(submit.mock.calls.at(-1)?.[1]).not.toHaveProperty("images");
    app.rerender(view({ activeSessionId: "a" }, client));
    await tick();
    expect(app.lastFrame()).toContain("1 image: slow.png");
    app.unmount();
  });

  it("restores a rejected send's images to its session after switching away and back", async () => {
    load.mockReset();
    load.mockResolvedValueOnce([image]);
    const sending = deferred<never>();
    const submit = vi.fn().mockReturnValueOnce(sending.promise);
    const client = { submitPromptAccepted: submit } as unknown as CoreAPI;
    const app = render(view({}, client));
    await tick();
    await type(app, "/upload");
    expect(app.lastFrame()).toContain("1 image: slow.png");
    await type(app, "look");
    expect(submit).toHaveBeenCalledWith(
      "look",
      expect.objectContaining({ images: [image] }),
    );
    app.rerender(view({ activeSessionId: "b" }, client));
    await tick();
    app.rerender(view({ activeSessionId: "a" }, client));
    await tick();
    sending.reject(new Error("queue full"));
    await tick();
    expect(app.lastFrame()).toContain("1 image: slow.png");
    app.rerender(view({ activeSessionId: "b" }, client));
    await tick();
    expect(app.lastFrame()).not.toContain("image");
    app.rerender(view({ activeSessionId: "a" }, client));
    await tick();
    expect(app.lastFrame()).toContain("1 image: slow.png");
    app.unmount();
  });
});
