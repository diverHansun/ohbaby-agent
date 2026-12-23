// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { createDraftStore } from "./draft.js";

beforeEach(() => {
  sessionStorage.clear();
});

describe("draft workspace", () => {
  it("starts at No workspace and survives a reload of the store", () => {
    expect(createDraftStore().getSnapshot().workspaceDirectory).toBeNull();
    const store = createDraftStore();
    let notified = 0;
    store.subscribe(() => {
      notified += 1;
    });
    store.setWorkspace("/a");
    store.setWorkspace("/a");
    expect(notified).toBe(1);
    expect(createDraftStore().getSnapshot().workspaceDirectory).toBe("/a");
    store.setWorkspace(null);
    expect(createDraftStore().getSnapshot().workspaceDirectory).toBeNull();
  });

  it("keeps the whole selection together and across a reload", () => {
    const store = createDraftStore();
    store.setSelection({
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: ["/b", "/a", "/b", "/c"],
    });
    expect(createDraftStore().getSnapshot()).toMatchObject({
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: ["/b", "/c"],
    });
    // The same primary keeps the others; a different one starts afresh.
    store.setWorkspace("/a");
    expect(store.getSnapshot().additionalWorkspaceDirectories).toEqual([
      "/b",
      "/c",
    ]);
    store.resetWorkspace("/a");
    expect(store.getSnapshot().additionalWorkspaceDirectories).toEqual([]);
    store.setSelection({
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: ["/b"],
    });
    store.setWorkspace(null);
    expect(createDraftStore().getSnapshot()).toMatchObject({
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    });
  });

  it("reads an older draft as having no additional folders", () => {
    sessionStorage.setItem("ohbaby:draft-workspace:new", '"/a"');
    expect(createDraftStore().getSnapshot()).toEqual({
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: [],
      locked: false,
    });
  });

  it("stays locked until every hold is released, and never across a reload", () => {
    const store = createDraftStore();
    const first = store.hold();
    const second = store.hold();
    first();
    first();
    expect(store.getSnapshot().locked).toBe(true);
    expect(createDraftStore().getSnapshot().locked).toBe(false);
    second();
    expect(store.getSnapshot().locked).toBe(false);
    // A late release of an abandoned draft must not unlock the next one.
    const abandoned = store.hold();
    store.releaseHolds();
    const current = store.hold();
    abandoned();
    expect(store.getSnapshot().locked).toBe(true);
    current();
  });

  it("ignores unreadable stored values", () => {
    sessionStorage.setItem("ohbaby:draft-workspace:new", "{broken");
    expect(createDraftStore().getSnapshot().workspaceDirectory).toBeNull();
  });
});

describe("draft on an SSH device", () => {
  const remote = {
    draftId: "draft",
    label: "hansun-pi",
    deviceId: "device",
    target: { host: "hansun-pi" },
    folders: [
      {
        directory: "/srv/app",
        confirmed: { operationId: "secret-op", selectionId: "secret-sel" },
      },
    ],
  };

  it("keeps the local folders for switching back and never mixes them in", () => {
    const store = createDraftStore();
    const local = {
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: ["/b"],
    };
    store.setSelection(local);
    store.setRemote(remote);
    expect(store.getSnapshot()).toMatchObject({
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
      remote,
    });
    expect(store.localSelection()).toEqual(local);
    const onDevice = store.getSnapshot();
    store.setSelection(store.localSelection());
    expect(store.getSnapshot()).toEqual({ ...local, locked: false });
    store.restore(onDevice);
    expect(store.getSnapshot().remote).toBe(remote);
    expect(store.localSelection()).toEqual(local);
  });

  it("comes back after a reload without the host's confirmations", () => {
    createDraftStore().setRemote(remote);
    expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(
      "secret",
    );
    const restored = createDraftStore().getSnapshot().remote;
    expect(restored).toMatchObject({
      label: "hansun-pi",
      deviceId: "device",
      target: { host: "hansun-pi" },
      folders: [{ directory: "/srv/app" }],
    });
    expect(restored?.draftId).not.toBe("draft");
    createDraftStore().setWorkspace("/a");
    expect(createDraftStore().getSnapshot().remote).toBeUndefined();
  });
});
