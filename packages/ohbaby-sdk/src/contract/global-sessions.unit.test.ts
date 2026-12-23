import { describe, expect, it } from "vitest";
import {
  isUiWorkspaceSelection,
  normalizeSessionTitle,
} from "./global-sessions.js";

it("accepts SSH selection references only on a remote-only draft", () => {
  const ssh = { draftId: "draft", selections: ["choice"] };
  const choice = {
    workspaceDirectory: null,
    additionalWorkspaceDirectories: [],
    ssh,
  };
  expect(isUiWorkspaceSelection(choice)).toBe(true);
  for (const invalid of [
    null,
    { ...ssh, selections: [] },
    { ...ssh, host: "other" },
    { ...ssh, password: "fixture" },
  ])
    expect(isUiWorkspaceSelection({ ...choice, ssh: invalid })).toBe(false);
  expect(
    isUiWorkspaceSelection({ ...choice, workspaceDirectory: "/local" }),
  ).toBe(false);
  expect(
    isUiWorkspaceSelection({
      ...choice,
      additionalWorkspaceDirectories: ["/local"],
    }),
  ).toBe(false);
});

describe("normalizeSessionTitle", () => {
  it("trims the title and joins whitespace runs into one space", () => {
    expect(normalizeSessionTitle("  a \n\t b  ")).toBe("a b");
  });

  it("returns an empty string for whitespace only", () => {
    expect(normalizeSessionTitle(" \n ")).toBe("");
  });
});
