import type { UiSshRequest, UiSshResult } from "ohbaby-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT, fakeDaemon, session } from "./fake-daemon.test-support.js";
import { createOhbabyWebRuntime, type OhbabyWebRuntime } from "./index.js";

const runtimes: OhbabyWebRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
});

const TARGET = { host: "hansun-pi" };
const failure = (code: string, stage?: string): Response =>
  Response.json(
    { ok: false, error: { message: "refused", code, stage } },
    { status: 422 },
  );

async function start(
  answers: {
    /** Answers `browse`; the default logs in at once. */
    readonly browse?: () => UiSshResult;
    /** Answers `confirm` instead of confirming. */
    readonly confirm?: () => UiSshResult;
    /** Refuses a first send; undefined lets it through. */
    readonly refusePrompt?: () => Response | undefined;
  } = {},
): Promise<{
  readonly runtime: OhbabyWebRuntime;
  readonly ssh: UiSshRequest[];
  readonly prompts: { headers: Headers; body: Record<string, unknown> }[];
  readonly managed: string[];
}> {
  const daemon = fakeDaemon([session("A", "/a", "/a")]);
  const ssh: UiSshRequest[] = [];
  const prompts: { headers: Headers; body: Record<string, unknown> }[] = [];
  const managed: string[] = [];
  let next = 0;
  const runtime = createOhbabyWebRuntime(
    {
      baseUrl: "http://daemon.test",
      clientId: "web",
      token: "token",
      sshManagementToken: "manage",
    },
    {
      fetch: async (input, init = {}) => {
        const { pathname } = new URL(
          input instanceof Request ? input.url : input,
        );
        const headers = new Headers(init.headers);
        if (headers.get("x-ohbaby-ssh-management") === "manage")
          managed.push(pathname);
        const body: unknown =
          typeof init.body === "string" ? JSON.parse(init.body) : undefined;
        if (pathname === "/v1/ssh") {
          const request = body as UiSshRequest;
          ssh.push(request);
          if (request.action !== "cancel") next += 1;
          if (request.action === "browse")
            return Response.json({
              ok: true,
              ...(answers.browse?.() ?? {
                kind: "directory",
                operationId: `op-${String(next)}`,
                label: "hansun-pi",
                deviceId: "device",
                target: TARGET,
                directory: request.directory,
                home: "/home/pi",
                parent: null,
                children: [],
                skipped: 0,
              }),
            });
          if (request.action === "confirm")
            return Response.json({
              ok: true,
              ...(answers.confirm?.() ?? {
                kind: "selection",
                operationId: request.operationId,
                selectionId: `sel-${String(next)}`,
                directory: request.directory,
              }),
            });
          return Response.json({ ok: true, kind: "cancelled" });
        }
        if (pathname === "/v1/prompts" && init.method === "POST") {
          prompts.push({ headers, body: body as Record<string, unknown> });
          const refused = answers.refusePrompt?.();
          if (refused) return refused;
        }
        return daemon.fetch(input, init);
      },
    },
  );
  runtimes.push(runtime);
  await runtime.ready;
  await vi.waitFor(() => {
    const { connectionState, permissionSync } = runtime.store.getSnapshot();
    expect(connectionState).toBe("live");
    expect(permissionSync.binding).toBeTruthy();
  });
  return { runtime, ssh, prompts, managed };
}

const draft = (
  confirmed = true,
): Parameters<OhbabyWebRuntime["saveRemoteDraft"]>[0] => ({
  draftId: "draft",
  label: "hansun-pi",
  deviceId: "device",
  target: TARGET,
  folders: ["/srv/app", "/srv/lib"].map((directory, index) => ({
    directory,
    ...(confirmed
      ? {
          confirmed: {
            operationId: "op",
            selectionId: `first-${String(index)}`,
          },
        }
      : {}),
  })),
});

it("sends the confirmed folders once, from the default directory, and then lets go", async () => {
  const { runtime, ssh, prompts, managed } = await start();
  await runtime.saveRemoteDraft(draft());
  await runtime.submitPrompt("first");
  expect(prompts).toHaveLength(1);
  expect(prompts[0].body.initialWorkspaces).toEqual({
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
    ssh: { draftId: "draft", selections: ["first-0", "first-1"] },
  });
  expect(
    decodeURIComponent(prompts[0].headers.get("x-ohbaby-directory") ?? ""),
  ).toBe(DEFAULT);
  await vi.waitFor(() => {
    expect(ssh).toEqual([{ action: "cancel", operationId: "op" }]);
  });
  // Only these requests carry the management token.
  expect(new Set(managed)).toEqual(new Set(["/v1/prompts", "/v1/ssh"]));
});

it("does not add the token or SSH folders to a local first message", async () => {
  const { runtime, prompts, managed } = await start();
  await runtime.submitPrompt("local");
  expect(prompts[0].body.initialWorkspaces).not.toHaveProperty("ssh");
  expect(managed).toEqual([]);
});

it("confirms the folders again on the same device after a reload", async () => {
  const { runtime, ssh, prompts } = await start();
  await runtime.saveRemoteDraft(draft(false));
  await runtime.submitPrompt("first");
  expect(ssh.slice(0, 3)).toEqual([
    {
      action: "browse",
      draftId: "draft",
      deviceId: "device",
      host: "hansun-pi",
      directory: "/srv/app",
    },
    { action: "confirm", operationId: "op-1", directory: "/srv/app" },
    { action: "confirm", operationId: "op-1", directory: "/srv/lib" },
  ]);
  expect(prompts[0].body.initialWorkspaces).toMatchObject({
    ssh: { selections: ["sel-2", "sel-3"] },
  });
});

it("renews expired folders once and sends the same request again", async () => {
  let refusals = 1;
  const { runtime, prompts } = await start({
    refusePrompt: () =>
      refusals-- > 0 ? failure("SSH_SELECTION_EXPIRED") : undefined,
  });
  await runtime.saveRemoteDraft(draft());
  await runtime.submitPrompt("first", { clientRequestId: "same" });
  expect(prompts.map(({ body }) => body.clientRequestId)).toEqual([
    "same",
    "same",
  ]);
  expect(prompts[1].body.initialWorkspaces).toMatchObject({
    ssh: { selections: ["sel-2", "sel-3"] },
  });
});

it("asks for a login instead of sending or falling back to this computer", async () => {
  const { runtime, ssh, prompts } = await start({
    browse: () => ({
      kind: "password",
      operationId: "ask",
      host: "hansun-pi",
      account: "pi",
    }),
  });
  await runtime.saveRemoteDraft(draft(false));
  await expect(runtime.submitPrompt("first")).rejects.toThrow(
    "Log in to hansun-pi",
  );
  expect(prompts).toEqual([]);
  expect(ssh.at(-1)).toEqual({ action: "cancel", operationId: "ask" });
  expect(runtime.draft.getSnapshot().remote).toMatchObject({
    loginNeeded: true,
    folders: [{ directory: "/srv/app" }, { directory: "/srv/lib" }],
  });
});

it("also asks when the login runs out while confirming a folder", async () => {
  const { runtime, ssh, prompts } = await start({
    confirm: () => ({
      kind: "password",
      operationId: "op-1",
      host: "hansun-pi",
      account: "pi",
    }),
  });
  await runtime.saveRemoteDraft(draft(false));
  await expect(runtime.submitPrompt("first")).rejects.toThrow(
    "Log in to hansun-pi",
  );
  expect(prompts).toEqual([]);
  expect(ssh.at(-1)).toEqual({ action: "cancel", operationId: "op-1" });
  expect(runtime.draft.getSnapshot().remote?.loginNeeded).toBe(true);
});

it("treats a refused folder check as not sent, and keeps the draft", async () => {
  const { runtime } = await start({
    refusePrompt: () => failure("DISCONNECTED", "admission"),
  });
  await runtime.saveRemoteDraft(draft());
  await expect(runtime.submitPrompt("first")).rejects.toThrow("refused");
  expect(runtime.store.getSnapshot().unknownPromptRequests).toEqual([]);
  expect(runtime.draft.getSnapshot().remote?.label).toBe("hansun-pi");
});

it("goes back to the local folders the draft had", async () => {
  const { runtime, ssh } = await start();
  await runtime.openDraft("/a");
  await runtime.saveRemoteDraft(draft());
  expect(runtime.draft.getSnapshot().workspaceDirectory).toBeNull();
  await runtime.useLocalDraft();
  expect(runtime.draft.getSnapshot()).toMatchObject({
    workspaceDirectory: "/a",
  });
  expect(runtime.draft.getSnapshot().remote).toBeUndefined();
  expect(ssh).toEqual([{ action: "cancel", operationId: "op" }]);
});
