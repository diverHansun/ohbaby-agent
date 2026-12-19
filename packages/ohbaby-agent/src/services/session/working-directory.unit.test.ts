import { matchesInitialWorkspaces } from "./workspace-selection.js";
import { describe, expect, it } from "vitest";
import {
  isSessionDirectoryCaseInsensitivePlatform,
  normalizeSessionDirectory,
  resolveSessionWorkspaceBinding,
  sameSessionDirectory,
} from "./working-directory.js";

describe("session project root comparison", () => {
  it("normalizes path separators and trailing slashes", () => {
    expect(
      normalizeSessionDirectory("D:\\Repo\\", { caseInsensitive: false }),
    ).toBe("D:/Repo");
  });

  it("keeps differently-cased POSIX roots distinct when comparison is case-sensitive", () => {
    expect(
      sameSessionDirectory("/repo/App", "/repo/app", {
        caseInsensitive: false,
      }),
    ).toBe(false);
    expect(
      sameSessionDirectory("/repo/App/", "/repo/App", {
        caseInsensitive: false,
      }),
    ).toBe(true);
  });

  it("folds case when comparison is case-insensitive", () => {
    expect(
      sameSessionDirectory("D:\\Repo\\", "d:/repo", {
        caseInsensitive: true,
      }),
    ).toBe(true);
  });

  it("defaults to case-insensitive comparison only on Windows", () => {
    expect(isSessionDirectoryCaseInsensitivePlatform("win32")).toBe(true);
    expect(isSessionDirectoryCaseInsensitivePlatform("linux")).toBe(false);
    expect(isSessionDirectoryCaseInsensitivePlatform("darwin")).toBe(false);
  });
});

it("requires matching current, pending and primary folders and compares additional folders as a set", () => {
  const selected = {
    workingDirectory: "/a",
    workspaceDirectory: "/a",
    additionalWorkspaceDirectories: ["/b", "/c"],
  };
  expect(matchesInitialWorkspaces(selected, "/a", ["/c", "/b"])).toBe(true);
  expect(matchesInitialWorkspaces(selected, "/a", ["/b"])).toBe(false);
  expect(
    matchesInitialWorkspaces(
      { ...selected, pendingWorkingDirectory: "/b" },
      "/a",
      ["/c", "/b"],
    ),
  ).toBe(false);
  expect(matchesInitialWorkspaces({ workingDirectory: "/a" }, "/a")).toBe(
    false,
  );
});

it("preserves the filesystem root and never matches an absent directory", () => {
  expect(sameSessionDirectory("/", "/")).toBe(true);
  expect(sameSessionDirectory(undefined, "/")).toBe(false);
});
it.skipIf(process.platform === "win32")(
  "distinguishes literal backslashes from nesting when moving and reusing sessions",
  () => {
    const current = {
      workingDirectory: "/repo/a\\b",
      workspaceDirectory: "/repo/a\\b",
    };
    expect(resolveSessionWorkspaceBinding(current, "/repo/a/b")).toEqual({
      workspaceDirectory: "/repo/a/b",
      pendingWorkingDirectory: "/repo/a/b",
    });
    expect(matchesInitialWorkspaces(current, "/repo/a/b")).toBe(false);
  },
);
