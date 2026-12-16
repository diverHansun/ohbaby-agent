import { describe, expect, it } from "vitest";
import { createOhbabyWebStore } from "../../store/store.js";
import { createBrowserDaemonClient } from "./client.js";

const config = {
  baseUrl: "http://localhost:4096",
  clientId: "client_rewind",
  token: "secret",
  directory: "/workspace",
};
const planHash = "a".repeat(64);

function recordingClient(response: unknown = { ok: true }): {
  readonly client: ReturnType<typeof createBrowserDaemonClient>;
  readonly requests: { url: string; method?: string; body: unknown }[];
} {
  const requests: { url: string; method?: string; body: unknown }[] = [];
  const client = createBrowserDaemonClient({
    config,
    store: createOhbabyWebStore(),
    fetch: (input, init) => {
      requests.push({
        url:
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url,
        method: init?.method,
        body:
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as unknown)
            : undefined,
      });
      return Promise.resolve(Response.json(response));
    },
  });
  return { client, requests };
}

describe("rewind files transport (rewind files R14, W1–W3)", () => {
  it("keeps files and planHash in the rewind body with the edited text", async () => {
    const { client, requests } = recordingClient({
      sessionId: "s 1",
      restoredText: "old",
    });
    await client.rewindSession({
      sessionId: "s 1",
      promptId: "p1",
      text: "",
      files: "force",
      planHash,
    });
    await client.rewindSession({ sessionId: "s 1", promptId: "p1", text: "x" });
    expect(requests).toEqual([
      {
        url: "http://localhost:4096/v1/sessions/s%201/rewind",
        method: "POST",
        body: { promptId: "p1", text: "", files: "force", planHash },
      },
      {
        url: "http://localhost:4096/v1/sessions/s%201/rewind",
        method: "POST",
        // A conversation-only rewind sends neither field.
        body: { promptId: "p1", text: "x" },
      },
    ]);
  });

  it("rejects a file rewind without the preview's plan hash before sending", async () => {
    const { client, requests } = recordingClient();
    await expect(
      client.rewindSession({ sessionId: "s", promptId: "p", files: "restore" }),
    ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
    expect(requests).toHaveLength(0);
  });

  it("posts preview, Undo check and Undo to their session paths", async () => {
    const { client, requests } = recordingClient({ available: true });
    await client.previewRewind({ sessionId: "s/1", promptId: "p1" });
    await client.checkUndoRewind({ sessionId: "s/1", revision: 3 });
    await client.previewUndoRewind({ sessionId: "s/1", revision: 3 });
    await client.undoRewind({
      sessionId: "s/1",
      revision: 3,
      planHash,
      confirmed: true,
    });
    expect(requests).toEqual([
      {
        url: "http://localhost:4096/v1/sessions/s%2F1/rewind/preview",
        method: "POST",
        body: { promptId: "p1" },
      },
      {
        url: "http://localhost:4096/v1/sessions/s%2F1/rewind/undo/check",
        method: "POST",
        body: { revision: 3 },
      },
      {
        url: "http://localhost:4096/v1/sessions/s%2F1/rewind/undo/preview",
        method: "POST",
        body: { revision: 3 },
      },
      {
        url: "http://localhost:4096/v1/sessions/s%2F1/rewind/undo",
        method: "POST",
        body: { revision: 3, planHash, confirmed: true },
      },
    ]);
  });

  it.each([
    ["REWIND_CONFIRMATION_REQUIRED", 409],
    ["REWIND_FILES_CONFLICT", 409],
    ["REWIND_UNDO_EXPIRED", 409],
    ["REWIND_FILES_FAILED", 500],
  ])("keeps the %s code and status", async (code, status) => {
    const client = createBrowserDaemonClient({
      config,
      store: createOhbabyWebStore(),
      fetch: () =>
        Promise.resolve(
          Response.json(
            { ok: false, error: { code, message: "no" } },
            { status },
          ),
        ),
    });
    await expect(
      client.undoRewind({ sessionId: "s", revision: 1 }),
    ).rejects.toMatchObject({ code, status });
  });
});
