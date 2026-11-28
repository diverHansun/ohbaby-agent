import { describe, expect, it } from "vitest";
import type { WorkspaceScopeSummary } from "../../api/daemon/wire.js";
import { recentWorkspaces } from "./recent-workspaces.js";

function workspace(
  directory: string,
  lastOpenedAt: number,
  position: number,
): WorkspaceScopeSummary {
  return { available: true, directory, lastOpenedAt, loaded: false, position };
}

function chat(workspaceDirectory: string | null, at: number) {
  return { workspaceDirectory, updatedAt: new Date(at).toISOString() };
}

describe("recentWorkspaces", () => {
  it("puts the workspace with the latest chat activity first", () => {
    const order = recentWorkspaces(
      [workspace("/a", 100, 0), workspace("/b", 200, 1), workspace("/c", 0, 2)],
      [chat("/c", 5_000), chat("/a", 3_000), chat(null, 9_000)],
    );
    expect(order.map((item) => item.directory)).toEqual(["/c", "/a", "/b"]);
  });

  it("counts a later open over an older chat, and keeps sidebar order on ties", () => {
    const order = recentWorkspaces(
      [workspace("/a", 0, 1), workspace("/b", 0, 0), workspace("/c", 8_000, 2)],
      [chat("/c", 1_000)],
    );
    expect(order.map((item) => item.directory)).toEqual(["/c", "/b", "/a"]);
  });
});
