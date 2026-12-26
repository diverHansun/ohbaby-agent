import type { UiSshRequest, UiSshResult } from "ohbaby-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT,
  fakeDaemon,
  session,
  SKILLS,
} from "./fake-daemon.test-support.js";
import { createOhbabyWebRuntime, type OhbabyWebRuntime } from "./index.js";

const runtimes: OhbabyWebRuntime[] = [];
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
  // Node 25 keeps a process-wide sessionStorage between these independent tabs.
  if (typeof sessionStorage !== "undefined") sessionStorage.clear();
});

const TARGET = { host: "hansun-pi" };
const failure = (code: string, stage?: string): Response =>
  Response.json(
    { ok: false, error: { message: "refused", code, stage } },
    { status: 422 },
  );

async function start(
  answers: {
    readonly wait?: (action: string) => Promise<void> | undefined;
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
          await answers.wait?.(request.action);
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
        if (pathname === "/v1/commands" && init.method !== "POST") {
          await answers.wait?.("catalog");
          return Response.json({ ok: true, catalog: SKILLS });
        }
        if (
          ["/v1/prompts", "/v1/commands"].includes(pathname) &&
          init.method === "POST"
        ) {
          prompts.push({ headers, body: body as Record<string, unknown> });
          await answers.wait?.("submit");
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

it("adds no SSH folders to a local first message", async () => {
  const { runtime, prompts, managed } = await start();
  await runtime.submitPrompt("local");
  expect(prompts[0].body.initialWorkspaces).not.toHaveProperty("ssh");
  // The host decides which chats need the token; the page sends it with work.
  expect(new Set(managed)).toEqual(new Set(["/v1/prompts"]));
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
    "Connect to hansun-pi",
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
    "Connect to hansun-pi",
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
  await runtime.useLocalDraft();
  expect(runtime.draft.getSnapshot().remote).toBeUndefined();
});

it.each(["prompt", "skill"])(
  "keeps the SSH target fixed until an unknown first %s is checked",
  async (kind) => {
    const { runtime, prompts } = await start({
      refusePrompt: () => {
        throw new TypeError("response lost");
      },
    });
    await runtime.openDraft("/a");
    await runtime.saveRemoteDraft(draft());
    const sending =
      kind === "skill"
        ? runtime.executeSlashCommand({
            text: "/review now",
            clientRequestId: "lost",
          })
        : runtime.submitPrompt("first", { clientRequestId: "lost" });
    await expect(sending).rejects.toThrow("response lost");
    await expect(runtime.useLocalDraft()).rejects.toThrow(/submission/i);
    await expect(
      runtime.saveDraftWorkspaces({
        workspaceDirectory: "/a",
        additionalWorkspaceDirectories: [],
      }),
    ).rejects.toThrow(/submission/i);
    await expect(
      runtime.saveRemoteDraft({ ...draft(), draftId: "other" }),
    ).rejects.toThrow(/submission/i);
    expect(runtime.draft.getSnapshot().remote).toEqual(draft());
    expect(prompts).toHaveLength(1);
    const beforeNew = runtime.getSelectionGeneration();
    await runtime.saveRemoteDraft({ ...draft(), draftId: "other" }, "new");
    expect(runtime.getSelectionGeneration()).toBeGreaterThan(beforeNew);
    expect(runtime.draft.getSnapshot().remote?.draftId).toBe("other");
    await runtime.openDraft("/a");
    expect(runtime.draft.getSnapshot().workspaceDirectory).toBe("/a");
  },
);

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

it.each([
  ["prompt", "browse"],
  ["skill", "browse"],
  ["skill", "catalog"],
  ["prompt", "confirm"],
  ["prompt", "submit"],
  ["prompt", "expiry"],
])(
  "keeps a new SSH draft while the old %s waits for %s",
  async (kind, step) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pauseAt = step === "expiry" ? "submit" : step;
    const wait = vi.fn((action: string) =>
      action === pauseAt ? held : undefined,
    );
    const { runtime, prompts, ssh } = await start({
      wait,
      refusePrompt:
        step === "expiry"
          ? (): Response => failure("SSH_SELECTION_EXPIRED")
          : undefined,
      confirm:
        step === "confirm"
          ? (): UiSshResult => ({
              kind: "password",
              operationId: "op-1",
              host: TARGET.host,
              account: "pi",
            })
          : undefined,
    });
    await runtime.saveRemoteDraft(draft(pauseAt === "submit"));
    // The composer locks the active draft. The sidebar can still open a new one.
    if (kind === "prompt" && step === "browse") runtime.draft.hold();
    const sending =
      kind === "skill"
        ? runtime.executeSlashCommand({ text: "/review now" })
        : runtime.submitPrompt("first");
    await vi.waitFor(() => {
      expect(wait).toHaveBeenCalledWith(pauseAt);
    });
    const next = {
      ...draft(),
      draftId: "other",
      deviceId: "other-device",
      label: "other",
      target: { host: "other" },
      folders: [
        {
          directory: "/other",
          confirmed: {
            operationId: "other-op",
            selectionId: "other-selection",
          },
        },
      ],
    };
    await runtime.saveRemoteDraft(next);
    release();
    if (step === "submit") await sending;
    else await expect(sending).rejects.toThrow(/changed/i);
    expect(prompts).toHaveLength(pauseAt === "submit" ? 1 : 0);
    if (step === "browse" || step === "confirm")
      expect(ssh).toContainEqual({ action: "cancel", operationId: "op-1" });
    expect(runtime.draft.getSnapshot().locked).toBe(false);
    expect(runtime.draft.getSnapshot().remote).toEqual(next);
  },
);

it("keeps the SSH confirmation for first send and transfers a terminal registered during submission", async () => {
  const { runtime, prompts, ssh } = await start();
  await runtime.saveRemoteDraft(draft());
  const panels = runtime.draftPanels;
  if (!panels) throw new Error("missing draft panels");
  const key = panels.snapshot().key;
  const adopt = vi.fn();
  panels.onTransfer(adopt);
  const command = await runtime.withPanelDraft?.(async (selection) =>
    Promise.resolve(selection),
  );
  expect(command?.ssh?.selections).toEqual(["first-0", "first-1"]);
  expect(ssh).toEqual([]);
  let registered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    registered = resolve;
  });
  const registering = panels.register(async () => {
    await waiting;
    return {
      id: "t1",
      draftId: "open-1",
      directory: "/srv/app",
      title: "shell",
      shell: "bash",
      remoteLabel: "pi",
      createdAt: 0,
      state: "starting",
    };
  });
  const pending = runtime.submitPrompt("first", {
    clientRequestId: "test-first",
  });
  await expect(runtime.useLocalDraft()).rejects.toThrow(/terminal/i);
  expect(prompts).toHaveLength(0);
  registered();
  await registering;
  const receipt = await pending;
  expect(prompts[0].body.initialWorkspaces).toMatchObject({
    terminalDraftId: "open-1",
    ssh: { selections: ["first-0", "first-1"] },
  });
  expect(adopt).toHaveBeenCalledWith(key, receipt.sessionId);
  expect(panels.snapshot().id).toBeUndefined();
  expect(panels.snapshot().key).not.toBe(key);
});

it("only transfers the submitted local draft when another chat starts before its receipt", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { runtime, prompts } = await start({
    wait: (action) => (action === "submit" ? held : undefined),
  });
  const panels = runtime.draftPanels;
  if (!panels) throw new Error("missing panels");
  const adopt = vi.fn();
  panels.onTransfer(adopt);
  const previous = panels.snapshot().key;
  const pending = runtime.submitPrompt("first");
  await vi.waitFor(() => {
    expect(prompts).toHaveLength(1);
  });
  await runtime.openDraft("/a");
  const next = panels.snapshot().key;
  expect(next).not.toBe(previous);
  panels.sent("later");
  release();
  const oldReceipt = await pending;
  expect(panels.snapshot().key).toBe(next);
  expect(adopt).toHaveBeenCalledWith(previous, oldReceipt.sessionId);
  panels.accepted("later", "second");
  expect(adopt).toHaveBeenCalledWith(next, "second");
});

it("blocks changing a draft device until the last terminal is closed", async () => {
  const { runtime } = await start();
  await runtime.saveRemoteDraft(draft());
  const panels = runtime.draftPanels;
  if (!panels) throw new Error("missing draft panels");
  await panels.register(async () =>
    Promise.resolve({
      id: "ta",
      draftId: "d1",
      directory: "/srv/app",
      title: "t",
      shell: "bash",
      state: "running",
      createdAt: 0,
    }),
  );
  await expect(runtime.openDraft(null)).rejects.toThrow(/terminal/i);
  await expect(
    runtime.saveRemoteDraft({ ...draft(), deviceId: "other" }, "new"),
  ).rejects.toThrow(/terminal/i);
  await expect(
    runtime.saveRemoteDraft({ ...draft(), target: { ...TARGET, port: 2222 } }),
  ).rejects.toThrow(/terminal/i);
  await runtime.saveRemoteDraft({
    ...draft(),
    folders: [...draft().folders].reverse(),
  });
  expect(panels.snapshot().id).toBe("d1");
  panels.released("d1");
  await runtime.useLocalDraft();
  expect(runtime.draft.getSnapshot().remote).toBeUndefined();
});
