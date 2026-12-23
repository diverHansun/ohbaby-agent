import {
  SESSION_OCCUPIED_ERROR_CODE,
  SESSION_OCCUPIED_MESSAGE,
  type UiSlashCommandInvocation,
} from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT,
  fakeDaemon,
  session,
} from "../../runtime/fake-daemon.test-support.js";
import { createOhbabyWebStore } from "../../store/store.js";
import {
  createBrowserDaemonClient,
  type BrowserDaemonClient,
} from "./client.js";

let client: BrowserDaemonClient | undefined;
let page: EventTarget;
beforeEach(() => {
  page = new EventTarget();
  vi.stubGlobal("window", page);
});
afterEach(async () => {
  await client?.close();
  client = undefined;
  vi.unstubAllGlobals();
});

interface Call {
  readonly method: string;
  readonly path: string;
  readonly keepalive: boolean;
  readonly token: string | null;
  readonly clientId: string | null;
  readonly directory: string | null;
}

async function connect(
  answer?: (path: string) => Response | undefined,
): Promise<{
  readonly daemon: ReturnType<typeof fakeDaemon>;
  readonly store: ReturnType<typeof createOhbabyWebStore>;
  readonly client: BrowserDaemonClient;
  readonly released: () => readonly Call[];
}> {
  const daemon = fakeDaemon([session("mine", null, DEFAULT)]);
  const calls: Call[] = [];
  const store = createOhbabyWebStore();
  const connected = createBrowserDaemonClient({
    config: {
      baseUrl: "http://daemon.test",
      clientId: "web",
      directory: DEFAULT,
      token: "token",
    },
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      const path = new URL(input as string).pathname;
      calls.push({
        method: init.method ?? "GET",
        path,
        keepalive: init.keepalive === true,
        token: headers.get("authorization"),
        clientId: headers.get("x-ohbaby-client-id"),
        directory: decodeURIComponent(headers.get("x-ohbaby-directory") ?? ""),
      });
      return answer?.(path) ?? daemon.fetch(input, init);
    },
    store,
  });
  client = connected;
  await connected.connect();
  await connected.selectSession("mine");
  await vi.waitFor(() => {
    expect(store.getSnapshot().sessionSync.status).toBe("ready");
  });
  return {
    daemon,
    store,
    client: connected,
    released: () => calls.filter((call) => call.method === "DELETE"),
  };
}

function pageHide(persisted: boolean): void {
  page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
}

const RELEASE: Call = {
  method: "DELETE",
  path: "/v1/clients/current",
  keepalive: true,
  token: "Bearer token",
  clientId: "web",
  // Registered with this directory's instance, so only that one can let go.
  directory: DEFAULT,
};

it("releases the client once on an explicit close", async () => {
  const { client: connected, released } = await connect();
  expect(released()).toEqual([]);
  await connected.close();
  await connected.close();
  pageHide(false);
  expect(released()).toEqual([RELEASE]);
});

it("releases on leaving the page, not on a page kept for back/forward", async () => {
  const { client: connected, released } = await connect();
  pageHide(true);
  expect(released()).toEqual([]);
  expect(connected.closed).toBe(false);
  pageHide(false);
  expect(released()).toEqual([RELEASE]);
  expect(connected.closed).toBe(true);
});

it("closes even when the daemon does not take the release", async () => {
  const { daemon, client: connected } = await connect();
  daemon.failing.add("/v1/clients/current");
  await expect(connected.close()).resolves.toBeUndefined();
});

it("treats a refused skill as not run: nothing unconfirmed is left behind", async () => {
  const { store, client: connected } = await connect((path) =>
    path.startsWith("/v1/commands")
      ? Response.json(
          {
            ok: false,
            error: {
              code: SESSION_OCCUPIED_ERROR_CODE,
              message: SESSION_OCCUPIED_MESSAGE,
            },
          },
          { status: 409 },
        )
      : undefined,
  );
  const invocation: UiSlashCommandInvocation = {
    argumentMode: "raw",
    argv: [],
    body: "",
    clientInvocationId: "invocation",
    clientRequestId: "request",
    commandId: "skill.review",
    path: ["review"],
    raw: "/review",
    rawArgs: "",
    sessionId: "mine",
    surface: "tui",
  };
  store.beginCommand(invocation);
  await expect(connected.executeCommand(invocation)).rejects.toMatchObject({
    code: SESSION_OCCUPIED_ERROR_CODE,
    message: SESSION_OCCUPIED_MESSAGE,
  });
  expect(store.getSnapshot().unknownPromptRequests).toEqual([]);
  expect(store.getSnapshot().view.commandNotices).toEqual([]);
});
