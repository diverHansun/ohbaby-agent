import type { CoreSession } from "ohbaby-agent";
import { describe, expect, it } from "vitest";
import {
  globalSessionErrorStatus,
  parseGlobalSessionLimit,
  parseSessionWorkspaceUpdate,
  toUiGlobalSession,
} from "./global-sessions.js";

const session: CoreSession = {
  id: "s1",
  projectId: "global",
  workingDirectory: "/repo/a",
  pendingWorkingDirectory: "/repo/b",
  workspaceDirectory: "/repo/b",
  title: "First",
  agentName: "default",
  createdAt: 0,
  updatedAt: 1_000,
  status: "active",
  stats: { messageCount: 2 },
  childrenIds: [],
  isSubagent: false,
};

describe("global session wire format", () => {
  it("exposes the same opaque SSH group in lists and search, without login evidence", () => {
    const remoteWorkspace = {
      target: {
        host: "lab",
        expectedIdentity: {
          account: "private-account",
          fingerprint: "private-key-id",
        },
      },
      directories: [{ id: "w9", path: "/repo/b", key: "/repo/b" }],
      accessVersion: 2,
      nextId: 10,
      disconnected: false,
    };
    const item = toUiGlobalSession({
      ...session,
      workspaceDirectory: undefined,
      pendingWorkingDirectory: undefined,
      remoteWorkspace,
    });
    expect(item.remoteWorkspace).toMatchObject({
      label: "lab",
      accessVersion: 2,
      disconnected: false,
      directories: [{ id: "w9", path: "/repo/b" }],
    });
    expect(item.remoteWorkspace?.directories[0].groupId).toMatch(/^ssh:/u);
    expect(JSON.stringify(item)).not.toContain("private-");
    expect(item.workspaceDirectory).toBeNull();
  });

  it("sends running only while a turn is in progress", () => {
    expect(toUiGlobalSession(session)).not.toHaveProperty("running");
    expect(toUiGlobalSession({ ...session, running: true }).running).toBe(true);
  });

  it("separates the project from the working directories", () => {
    expect(toUiGlobalSession(session)).not.toHaveProperty("projectDirectory");
    expect(toUiGlobalSession(session)).toEqual({
      id: "s1",
      title: "First",
      status: "active",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(1_000).toISOString(),
      messageCount: 2,
      workspaceDirectory: "/repo/b",
      additionalWorkspaceDirectories: [],
      workingDirectory: "/repo/a",
      pendingWorkingDirectory: "/repo/b",
    });
    expect(
      toUiGlobalSession({
        ...session,
        workspaceDirectory: undefined,
        pendingWorkingDirectory: undefined,
      }),
    ).toMatchObject({ workspaceDirectory: null, workingDirectory: "/repo/a" });
  });

  it("sends the latest turn end as an ISO time only when known", () => {
    expect(toUiGlobalSession(session)).not.toHaveProperty("lastTurnEndedAt");
    expect(
      toUiGlobalSession({ ...session, lastTurnEndedAt: 5_000 }),
    ).toMatchObject({ lastTurnEndedAt: new Date(5_000).toISOString() });
  });

  it("sends unread only when set", () => {
    expect(toUiGlobalSession(session)).not.toHaveProperty("unread");
    expect(toUiGlobalSession({ ...session, unread: true })).toMatchObject({
      unread: true,
    });
  });

  it("parses page sizes", () => {
    expect(parseGlobalSessionLimit(undefined)).toBeUndefined();
    expect(parseGlobalSessionLimit("20")).toBe(20);
    for (const invalid of ["0", "-1", "1.5", "many"]) {
      expect(() => parseGlobalSessionLimit(invalid)).toThrow(
        "limit must be a positive integer",
      );
    }
  });

  it("requires a directory or an explicit null", () => {
    expect(parseSessionWorkspaceUpdate({ workspaceDirectory: "/repo" })).toBe(
      "/repo",
    );
    expect(
      parseSessionWorkspaceUpdate({ workspaceDirectory: null }),
    ).toBeNull();
    for (const invalid of [
      {},
      { projectDirectory: "/repo" },
      { workspaceDirectory: "" },
      { workspaceDirectory: 1 },
      null,
    ]) {
      expect(() => parseSessionWorkspaceUpdate(invalid)).toThrow(
        "workspaceDirectory must be a directory path or null",
      );
    }
  });

  it("maps failures to HTTP status", () => {
    const failure = (code: string): unknown => ({ code });
    expect(globalSessionErrorStatus(failure("REWIND_SKILL_UNAVAILABLE"))).toBe(
      400,
    );
    expect(globalSessionErrorStatus(failure("INVALID_CURSOR"))).toBe(400);
    expect(globalSessionErrorStatus(failure("directory-unavailable"))).toBe(
      400,
    );
    expect(
      globalSessionErrorStatus(failure("DEFAULT_DIRECTORY_NOT_WORKSPACE")),
    ).toBe(400);
    expect(globalSessionErrorStatus(failure("SESSION_NOT_FOUND"))).toBe(404);
    expect(globalSessionErrorStatus(failure("SESSION_ARCHIVED"))).toBe(409);
    expect(globalSessionErrorStatus(new Error("boom"))).toBe(500);
  });
});
