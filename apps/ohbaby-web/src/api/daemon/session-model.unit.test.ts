import { expect, it } from "vitest";
import { createBrowserDaemonClient } from "./client.js";
import { createOhbabyWebStore } from "../../store/store.js";

it("forwards model writes and scoped reads without reusing the global model response", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const client = createBrowserDaemonClient({
    config: {
      baseUrl: "http://localhost:4096",
      clientId: "model-client",
      token: "secret",
      directory: "/workspace",
    },
    store: createOhbabyWebStore(),
    fetch: (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      // Connecting itself is not under test; the stream stays silent.
      if (url.endsWith("/v1/events")) return new Promise(() => undefined);
      if (!url.endsWith("/v1/clients")) requests.push({ url, init });
      return Promise.resolve(
        Response.json({
          ok: true,
          model: null,
          session: { id: "s", modelEntryId: "a" },
          active: { id: "a" },
          models: [],
        }),
      );
    },
  });
  // Model reads wait for the registration this starts.
  void client.connect().catch(() => undefined);
  await client.getCurrentModel();
  await client.getCurrentModel({ sessionId: "chat/a b" });
  await client.updateSessionModel({ sessionId: "chat/a b", modelEntryId: "a" });
  await client.selectDefaultModel("a");
  await client.selectSubagentModel({
    entryId: "agent",
    reasoning: { enabled: true, effort: "low" },
  });
  expect(
    requests.map(
      (request) => new URL(request.url).pathname + new URL(request.url).search,
    ),
  ).toEqual([
    "/v1/model",
    "/v1/model?sessionId=chat%2Fa+b",
    "/v1/sessions/chat%2Fa%20b/model",
    "/v1/settings/models/active",
    "/v1/settings/models/subagent",
  ]);
  expect(JSON.parse(requests[2]?.init?.body as string)).toEqual({
    modelEntryId: "a",
  });
  expect(JSON.parse(requests[3]?.init?.body as string)).toEqual({ id: "a" });
  expect(
    new Headers(requests[3]?.init?.headers).has("x-ohbaby-directory"),
  ).toBe(false);
  expect(JSON.parse(requests[4]?.init?.body as string)).toEqual({
    id: "agent",
    reasoning: { enabled: true, effort: "low" },
  });
  expect(
    new Headers(requests[4]?.init?.headers).has("x-ohbaby-directory"),
  ).toBe(false);
  void client.close();
});
