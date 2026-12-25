import { once } from "node:events";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  SSH_MANAGEMENT_HEADER,
  type TerminalInfo,
  type TerminalOwner,
  type TerminalServerMessage,
} from "ohbaby-sdk";
import {
  TerminalManager,
  type TerminalLocation,
} from "../../../terminal/terminal-manager.js";
import type { TerminalPty } from "../../../terminal/pty.js";
import { listenToNodeServer } from "../../../transport/node-listen.js";
import {
  createTerminalWebSocketTransport,
  registerTerminalRoutes,
  TerminalWebSocketViewer,
} from "./terminals.js";

it("delivers a large snapshot, subsequent output, and exit in order over a real socket", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (typeof address === "string" || address === null)
    throw new Error("Missing listener");
  const data = "x".repeat(3 * 1024 * 1024);
  server.on("connection", (socket) => {
    const viewer = new TerminalWebSocketViewer(socket);
    viewer.send({ type: "snapshot", data, cols: 500, rows: 200 });
    viewer.send({ type: "output", data: "after-snapshot" });
    viewer.send({ type: "exit", exitCode: 0 });
    viewer.close(1000);
  });
  const client = new WebSocket(`ws://127.0.0.1:${String(address.port)}`);
  const messages: TerminalServerMessage[] = [];
  client.on("message", (message) => {
    if (Buffer.isBuffer(message))
      messages.push(JSON.parse(message.toString()) as TerminalServerMessage);
  });
  try {
    expect((await once(client, "close"))[0]).toBe(1000);
    expect(messages).toEqual([
      { type: "snapshot", data, cols: 500, rows: 200 },
      { type: "output", data: "after-snapshot" },
      { type: "exit", exitCode: 0 },
    ]);
  } finally {
    client.terminate();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

it("gates draft and session SSH terminals on both owner and trusted page through takeover", async () => {
  const app = new Hono();
  const location: TerminalLocation = {
    directory: "/remote",
    ssh: {
      target: {
        host: "pi",
        expectedIdentity: { account: "pi", fingerprint: "never serialized" },
      },
      label: "Pi",
      windows: false,
    },
  };
  let trusted = true;
  let active: string | undefined;
  let output: ((data: string) => void) | undefined;
  const written = vi.fn();
  const pty: TerminalPty = {
    pid: 42,
    write: written,
    resize: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    onData(listener) {
      output = listener;
      return { dispose: vi.fn() };
    },
    onExit() {
      return { dispose: vi.fn() };
    },
    inspectChildren() {
      return Promise.resolve([]);
    },
    terminate() {
      return Promise.resolve();
    },
  };
  const manager = new TerminalManager({
    createPty: (): Promise<{ pty: TerminalPty; shell: string }> =>
      Promise.resolve({ pty, shell: "ssh" }),
  });
  const options = {
    host: "127.0.0.1",
    manager,
    authToken: "token",
    authorizedSsh: (token?: string): boolean => trusted && token === "page",
    authorizedOwner: (id: string | undefined, owner: TerminalOwner): boolean =>
      id === "current" && owner.sessionId === active,
    createForSession: vi.fn<() => Promise<TerminalInfo>>(),
    resolveDraft: (): Promise<TerminalLocation> => Promise.resolve(location),
  };
  registerTerminalRoutes(app, options);
  const server = await listenToNodeServer({
    app,
    host: options.host,
    port: 0,
    webSocket: createTerminalWebSocketTransport(options),
  });
  const bearer = { authorization: "Bearer token" };
  const page = { ...bearer, [SSH_MANAGEMENT_HEADER]: "page" };
  const headers = { ...page, "x-ohbaby-client-id": "current" };
  const protocols = ["ohbaby.terminal.v1", "ohbaby.bearer.dG9rZW4"];
  const authorized = [...protocols, "ohbaby.ssh.page"];
  const body = JSON.stringify({
    cols: 80,
    rows: 24,
    draft: {
      ssh: { draftId: "picker", selections: ["w"] },
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    },
  });
  const endpoint = server.url + "/v1/terminals";
  try {
    expect(
      (await fetch(endpoint, { method: "POST", body, headers: bearer })).status,
    ).toBe(403);
    expect(
      (await fetch(endpoint, { method: "POST", body, headers: page })).status,
    ).toBe(404);
    expect(
      (
        await fetch(endpoint, {
          method: "POST",
          body: JSON.stringify({ sessionId: "A", cols: 80, rows: 24 }),
          headers,
        })
      ).status,
    ).toBe(404);
    expect(options.createForSession).not.toHaveBeenCalled();
    const create = await fetch(endpoint, { method: "POST", body, headers });
    expect(create.status).toBe(201);
    const { terminal } = (await create.json()) as { terminal: TerminalInfo };
    expect(terminal.state).toBe("starting");
    const draft = terminal.draftId;
    if (!draft) throw new Error("No draft");
    const query = "?draftId=" + draft;
    const url = endpoint + "/" + terminal.id;
    const ws = url.replace(/^http:/, "ws:") + "/attach";
    const scoped = (await (
      await fetch(endpoint + query, { headers })
    ).json()) as { terminals: TerminalInfo[] };
    expect(scoped.terminals).toMatchObject([
      { id: terminal.id, draftId: draft, remoteLabel: "Pi" },
    ]);
    expect(scoped.terminals[0]).not.toHaveProperty("target");
    expect(scoped.terminals[0]).not.toHaveProperty("deviceId");
    expect(JSON.stringify(scoped)).not.toContain("never serialized");
    // Even a trusted page cannot enumerate drafts with the old query.
    expect(
      await (await fetch(endpoint + "?drafts=1", { headers })).json(),
    ).toMatchObject({ terminals: [] });
    for (const [scope, auth, protocol] of [
      ["", headers, authorized],
      [query, bearer, protocols],
      [query, page, authorized],
    ] as const) {
      expect(
        await (await fetch(endpoint + scope, { headers: auth })).json(),
      ).toMatchObject({ terminals: [] });
      expect(
        (await fetch(url + scope, { method: "DELETE", headers: auth })).status,
      ).toBe(404);
      const wrong = new WebSocket(ws + scope, protocol);
      expect((await once(wrong, "close"))[0]).toBe(4404);
    }
    const old = new WebSocket(ws + query + "&clientId=current", authorized);
    await once(old, "message");
    const closed = once(old, "close");
    manager.adoptDraft(draft, "A", location.ssh?.target);
    active = "A";
    await closed;
    expect((await fetch(endpoint + query, { headers })).status).toBe(409);
    expect(
      (await fetch(url + query, { method: "DELETE", headers })).status,
    ).toBe(404);
    const currentUrl = ws + "?sessionId=A&clientId=current";
    const current = new WebSocket(currentUrl, authorized);
    await once(current, "message");
    current.send(JSON.stringify({ type: "input", data: "allowed" }));
    await expect.poll(() => written.mock.calls.length).toBe(1);
    const revoked = once(current, "close");
    active = "B";
    current.send(JSON.stringify({ type: "input", data: "blocked" }));
    expect((await revoked)[0]).toBe(4401);
    expect(written.mock.calls).toEqual([["allowed"]]);
    expect((await fetch(endpoint + "?sessionId=A", { headers })).status).toBe(
      409,
    );
    expect(
      (await fetch(url + "?sessionId=A", { method: "DELETE", headers })).status,
    ).toBe(404);
    const wrong = new WebSocket(currentUrl, authorized);
    expect((await once(wrong, "close"))[0]).toBe(4404);

    active = "A";
    const reading = new WebSocket(currentUrl, authorized);
    await once(reading, "message");
    const read = vi.fn();
    reading.on("message", read);
    const stopped = once(reading, "close");
    active = "B";
    output?.("stale output");
    expect((await stopped)[0]).toBe(4401);
    expect(read).not.toHaveBeenCalled();

    active = "A";
    const expired = new WebSocket(currentUrl, authorized);
    await once(expired, "message");
    const expiredClose = once(expired, "close");
    trusted = false;
    expired.send(JSON.stringify({ type: "input", data: "blocked" }));
    expect((await expiredClose)[0]).toBe(4401);
    expect(written.mock.calls).toEqual([["allowed"]]);
  } finally {
    await server.stop();
    await manager.stop();
  }
});
