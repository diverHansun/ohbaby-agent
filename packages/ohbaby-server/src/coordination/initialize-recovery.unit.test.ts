import { expect, it, vi } from "vitest";
import type { UiBackendClient, UiPermissionBinding } from "ohbaby-sdk";
import { DaemonClientViewCoordinator } from "./client-view.js";
import {
  initializePermissionClient,
  setPermissionForClient,
} from "./permission-access.js";

it("makes repeated startup initialization preserve selection and authorization binding", async () => {
  const getSessionIndex = vi.fn().mockResolvedValue([]);
  const backend = { getSessionIndex } as unknown as UiBackendClient;
  const views = new DaemonClientViewCoordinator();
  const intent = {
    startupSessionMode: { type: "fresh" },
    initialPermission: { level: "default", mode: "auto" },
  };
  const first = await initializePermissionClient(
    backend,
    views,
    "client",
    intent,
    "epoch",
  );
  views.selectSession("client", "selected-later", first.bindingGeneration);
  const selected = views.binding("client", "epoch");
  expect(
    await initializePermissionClient(backend, views, "client", intent, "epoch"),
  ).toEqual(selected);
  expect(getSessionIndex).toHaveBeenCalledTimes(1);
});

it.each([[{ mode: "plan" }], [{ level: "full-access" }], [undefined]])(
  "applies explicit resume flags once without resetting the other field (%j)",
  async (initialPermission) => {
    const setPermission = vi.fn().mockResolvedValue(undefined);
    const backend = {
      getSessionIndex: () => Promise.resolve([{ id: "A" }, { id: "B" }]),
      setPermission,
    } as unknown as UiBackendClient;
    const views = new DaemonClientViewCoordinator();
    const intent = { resumeSessionId: "A", initialPermission };
    const first = await initializePermissionClient(
      backend,
      views,
      "cli",
      intent,
      "epoch",
    );
    views.selectSession("cli", "B", first.bindingGeneration);
    await initializePermissionClient(backend, views, "cli", intent, "epoch");
    expect(setPermission.mock.calls).toEqual(
      initialPermission ? [[{ sessionId: "A", ...initialPermission }]] : [],
    );
  },
);

it("rejects a stale binding even after returning to the original session", async () => {
  const setPermission = vi.fn();
  const backend = {
    getSessionIndex: () => Promise.resolve([{ id: "A" }, { id: "B" }]),
    setPermission,
  } as unknown as UiBackendClient;
  const views = new DaemonClientViewCoordinator();
  const first = await initializePermissionClient(
    backend,
    views,
    "cli",
    { resumeSessionId: "A" },
    "epoch",
  );
  views.selectSession("cli", "B", first.bindingGeneration);
  const onB = views.binding("cli", "epoch");
  await expect(
    setPermissionForClient(
      backend,
      views,
      "cli",
      { sessionId: "A", level: "full-access" },
      onB,
      "epoch",
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_SCOPE_CHANGED" });
  views.selectSession("cli", "A", onB.bindingGeneration);
  await expect(
    setPermissionForClient(
      backend,
      views,
      "cli",
      { sessionId: "A", level: "full-access" },
      first,
      "epoch",
    ),
  ).rejects.toMatchObject({ code: "PERMISSION_SCOPE_CHANGED" });
  expect(setPermission).not.toHaveBeenCalled();
});

it("carries fresh launch settings only into the first newly allocated chat", () => {
  const views = new DaemonClientViewCoordinator();
  views.initializeClient(
    "cli",
    { sessions: [] },
    { initialPermission: { level: "full-access" } },
  );
  const first = views.preparePromptSubmit(
    "cli",
    { initialPermission: { mode: "plan" } },
    () => "A",
  );
  expect(first.options).toMatchObject({
    sessionId: "A",
    initialPermission: { mode: "plan", level: "full-access" },
  });
  first.finishAdmission(true);
  const next = views.preparePromptSubmit(
    "cli",
    { initialPermission: { level: "full-access" } },
    () => "unused",
  );
  expect(next.options).toEqual({ sessionId: "A" });
  views.selectSession(
    "cli",
    null,
    views.binding("cli", "epoch").bindingGeneration,
  );
  const second = views.preparePromptSubmit("cli", undefined, () => "B");
  expect(second.options).toEqual({ sessionId: "B" });
});

it("preserves the first draft's choices if a concurrent submission creates the chat after the first fails", () => {
  const views = new DaemonClientViewCoordinator();
  views.initializeClient(
    "cli",
    { sessions: [] },
    { initialPermission: { mode: "plan" } },
  );
  const first = views.preparePromptSubmit(
    "cli",
    { initialPermission: { level: "full-access" } },
    () => "A",
  );
  const second = views.preparePromptSubmit(
    "cli",
    { clientRequestId: "second" },
    () => "unused",
  );
  first.finishAdmission(false);
  expect(second.options).toEqual({
    sessionId: "A",
    clientRequestId: "second",
    initialPermission: { mode: "plan", level: "full-access" },
  });
  second.finishAdmission(true);
  expect(
    views.preparePromptSubmit("cli", undefined, () => "unused").options,
  ).toEqual({ sessionId: "A" });
});

it("joins duplicate startup requests while a resume write is outstanding and retries after failure", async () => {
  let rejectFirst!: (reason: Error) => void;
  const firstWrite = new Promise<void>((_resolve, reject) => {
    rejectFirst = reject;
  });
  const setPermission = vi
    .fn()
    .mockImplementationOnce(() => firstWrite)
    .mockResolvedValue(undefined);
  const backend = {
    getSessionIndex: () => Promise.resolve([{ id: "A" }]),
    setPermission,
  } as unknown as UiBackendClient;
  const views = new DaemonClientViewCoordinator();
  const start = (initialPermission: {
    mode: "plan";
    level: "full-access";
  }): Promise<UiPermissionBinding> =>
    initializePermissionClient(
      backend,
      views,
      "cli",
      { resumeSessionId: "A", initialPermission },
      "epoch",
    );
  const first = start({ mode: "plan", level: "full-access" });
  await vi.waitFor(() => {
    expect(setPermission).toHaveBeenCalledTimes(1);
  });
  const duplicate = start({ level: "full-access", mode: "plan" });
  const both = Promise.allSettled([first, duplicate]);
  rejectFirst(new Error("save failed"));
  expect((await both).map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(setPermission).toHaveBeenCalledTimes(1);
  const retried = await start({ level: "full-access", mode: "plan" });
  expect(await start({ mode: "plan", level: "full-access" })).toEqual(retried);
  expect(setPermission).toHaveBeenCalledTimes(2);
});

it("does not repeat a resume write after a user changes the level during initialization", async () => {
  let finish!: () => void;
  let level = "default";
  const setPermission = vi.fn((update: { level: string }) => {
    level = update.level;
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const backend = {
    getSessionIndex: () => Promise.resolve([{ id: "A" }]),
    setPermission,
  } as unknown as UiBackendClient;
  const views = new DaemonClientViewCoordinator();
  const intent = {
    resumeSessionId: "A",
    initialPermission: { level: "full-access" },
  };
  const first = initializePermissionClient(
    backend,
    views,
    "cli",
    intent,
    "epoch",
  );
  await vi.waitFor(() => {
    expect(level).toBe("full-access");
  });
  level = "default";
  const second = initializePermissionClient(
    backend,
    views,
    "cli",
    intent,
    "epoch",
  );
  views.selectSession(
    "cli",
    "B",
    views.binding("cli", "epoch").bindingGeneration,
  );
  finish();
  const [a, b] = await Promise.all([first, second]);
  expect(a).toEqual(b);
  expect(a.rootSessionId).toBe("B");
  expect(
    await initializePermissionClient(backend, views, "cli", intent, "epoch"),
  ).toEqual(b);
  expect(level).toBe("default");
  expect(setPermission).toHaveBeenCalledTimes(1);
});
