import { describe, expect, it } from "vitest";
import { DaemonHttpClient } from "./http.js";

interface Call {
  readonly url: URL;
  readonly init: RequestInit;
}

const BASE = ["http:", "", "daemon.test"].join("/");

function client(
  respond: (url: URL) => Response,
  sshManagementToken?: string,
): {
  readonly http: DaemonHttpClient;
  readonly calls: Call[];
} {
  const calls: Call[] = [];
  const http = new DaemonHttpClient({
    baseUrl: BASE,
    clientId: "client-1",
    directory: "/work",
    token: "secret",
    ...(sshManagementToken === undefined ? {} : { sshManagementToken }),
    fetch: (input, init = {}): Promise<Response> => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input
            : input.url,
      );
      calls.push({ url, init });
      return Promise.resolve(respond(url));
    },
  });
  return { http, calls };
}

const accepted = (): Response =>
  Response.json(
    {
      ok: true,
      clientRequestId: "r1",
      createdAt: "2026-12-04T00:00:00Z",
      promptId: "p1",
      sessionId: "s1",
      status: "queued",
      userMessageId: "m1",
    },
    { status: 202 },
  );

it.each(["manage", undefined])(
  "sends the SSH token (%s) only with requests that can start or change work",
  async (token) => {
    const { http, calls } = client(accepted, token);
    await http.submitPromptAccepted({
      clientRequestId: "r1",
      sessionId: "s1",
      text: "hi",
    });
    await http.executeCommand({} as Parameters<typeof http.executeCommand>[0]);
    await http.resubmitRetainedPrompt({
      promptId: "p1",
      editLeaseId: "lease",
      operationId: "op",
      text: "again",
    });
    await http.resendSteerInput({ inputId: "i1", operationId: "op" });
    await http.steerQueuedPrompt("p1", "run", "r2");
    await http.editQueuedPrompt("p1", "lease", "edited");
    const working = calls.length;
    await http.renewPromptEditLease("p1", "lease");
    await http.cancelQueuedPrompt("p1");
    await http.archiveSession("s1");
    await http.listWorkspaceScopes();
    expect(working).toBe(6);
    expect(
      calls.map(({ init }) =>
        new Headers(init.headers).get("x-ohbaby-ssh-management"),
      ),
    ).toEqual(
      calls.map((_, index) => (index < working ? (token ?? null) : null)),
    );
  },
);

describe("prompt image transport", () => {
  it("sends image prompts to /v1/prompts/images and text prompts to /v1/prompts", async () => {
    const { http, calls } = client(accepted);
    const image = { name: "a.png", mimeType: "image/png", data: "iVBORw0K" };
    await http.submitPromptAccepted({
      clientRequestId: "r1",
      sessionId: "s1",
      text: "",
      images: [image],
    });
    await http.submitPromptAccepted({ clientRequestId: "r2", text: "hi" });
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/v1/prompts/images",
      "/v1/prompts",
    ]);
    expect(
      JSON.parse(await new Response(calls[0].init.body).text()),
    ).toMatchObject({
      text: "",
      images: [image],
    });
    expect(
      JSON.parse(await new Response(calls[1].init.body).text()),
    ).not.toHaveProperty("images");
  });

  it("reads a message image as a Blob under the binding, with auth", async () => {
    const { http, calls } = client(
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
    );
    const blob = await http.readPromptImage({
      sessionId: "s 1",
      messageId: "m1",
      imageId: "i1",
      runtimeEpoch: "epoch-1",
      bindingGeneration: 4,
    });
    expect(blob?.type).toBe("image/png");
    if (!blob) throw new Error("Expected the uploaded image");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    const { url, init } = calls[0];
    expect(url.pathname).toBe("/v1/sessions/s%201/messages/m1/images/i1");
    expect(url.searchParams.get("runtimeEpoch")).toBe("epoch-1");
    expect(url.searchParams.get("bindingGeneration")).toBe("4");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer secret",
    );
  });

  it("reports a missing image as undefined and other failures as errors", async () => {
    const missing = client(() =>
      Response.json(
        { ok: false, error: { message: "Image not found" } },
        { status: 404 },
      ),
    );
    await expect(
      missing.http.readPromptImage({
        sessionId: "s1",
        messageId: "m1",
        imageId: "i1",
      }),
    ).resolves.toBeUndefined();
    const stale = client(() =>
      Response.json(
        { ok: false, error: { message: "Binding changed" } },
        { status: 409 },
      ),
    );
    await expect(
      stale.http.readPromptImage({
        sessionId: "s1",
        messageId: "m1",
        imageId: "i1",
      }),
    ).rejects.toThrow("Binding changed");
  });
});
