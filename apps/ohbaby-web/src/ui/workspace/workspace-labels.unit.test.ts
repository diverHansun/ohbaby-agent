import { describe, expect, it } from "vitest";
import {
  distinctWorkspaceLabels,
  parentDirectory,
} from "./workspace-labels.js";

describe("distinctWorkspaceLabels", () => {
  it("adds parent folders only to names that collide", () => {
    const labels = distinctWorkspaceLabels([
      "/w/app/frontend/src",
      "/w/app/backend/src",
      "/w/ohbaby-agent",
    ]);
    expect(labels.get("/w/app/frontend/src")).toBe("frontend/src");
    expect(labels.get("/w/app/backend/src")).toBe("backend/src");
    expect(labels.get("/w/ohbaby-agent")).toBe("ohbaby-agent");
  });

  it("keeps climbing while the parents collide too", () => {
    const labels = distinctWorkspaceLabels([
      "/a/x/web/src",
      "/b/x/web/src",
      "/c/src",
    ]);
    expect(labels.get("/a/x/web/src")).toBe("a/x/web/src");
    expect(labels.get("/b/x/web/src")).toBe("b/x/web/src");
    expect(labels.get("/c/src")).toBe("c/src");
  });

  it("uses the Windows separator for Windows paths", () => {
    const labels = distinctWorkspaceLabels([
      String.raw`C:\one\src`,
      String.raw`C:\two\src`,
    ]);
    expect(labels.get(String.raw`C:\one\src`)).toBe(String.raw`one\src`);
  });
});

it.each([
  ["/Users/demo/repo", "/Users/demo"],
  ["/repo", "/"],
  ["/", undefined],
  ["C:\\work\\repo", "C:\\work"],
  ["C:\\repo", "C:\\"],
  ["C:\\", undefined],
])("finds the folder above %s", (directory, parent) => {
  expect(parentDirectory(directory)).toBe(parent);
});
