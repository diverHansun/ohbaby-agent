import { expect, it } from "vitest";
import { isValidFilePath, parseFilesSseEvent } from "./files.js";

it("keeps relative file paths literal across the JSON and directory APIs", () => {
  for (const name of [
    "reports/result.csv",
    "two words",
    '"quoted".csv',
    "100%/..data.txt",
    "项目/数据.csv",
  ])
    expect(isValidFilePath(name)).toBe(true);
  for (const name of [
    ".",
    "..",
    "a//b",
    "/root",
    "C:/x",
    "a\\b",
    "nul.txt",
    "a:b",
    "a\nb",
    "a\rb",
    "a\x7fb",
  ])
    expect(isValidFilePath(name)).toBe(false);
  expect(isValidFilePath("", true)).toBe(true);
  expect(isValidFilePath("")).toBe(false);
});

it("decodes both temporary Files notifications without chat replay state", () => {
  const base = {
    sessionId: "A",
    fileGeneration: "generation",
    timestamp: 1234,
  };
  for (const event of [
    { type: "files.changed", ...base, root: "session", dir: "reports" },
    {
      type: "files.changed",
      ...base,
      root: "workspace",
      workspace: "/B",
      dir: "src",
    },
    { type: "files.scope-changed", ...base, workspaceDirectory: null },
    {
      type: "files.scope-changed",
      ...base,
      workspaceDirectory: "/A",
      additionalWorkspaceDirectories: ["/B"],
    },
  ])
    expect(parseFilesSseEvent(event)).toEqual(event);
  for (const invalid of [
    {
      type: "files.changed",
      ...base,
      root: "session",
      dir: "",
      workspace: "/B",
    },
    {
      type: "files.changed",
      ...base,
      root: "workspace",
      dir: "",
      workspace: 4,
    },
    {
      type: "files.scope-changed",
      ...base,
      workspaceDirectory: "/A",
      additionalWorkspaceDirectories: [null],
    },
  ])
    expect(parseFilesSseEvent(invalid)).toBeUndefined();
  expect(
    parseFilesSseEvent({
      ...base,
      type: "files.changed",
      root: "invalid",
      dir: "",
    }),
  ).toBeUndefined();
});
