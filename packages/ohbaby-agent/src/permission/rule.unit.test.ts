import { describe, expect, it } from "vitest";
import { formatPermissionRule, parsePermissionPattern } from "./rule.js";

describe("permission rule DSL", () => {
  it("parses lowercase canonical tool patterns", () => {
    expect(parsePermissionPattern("bash(git *)")).toEqual({
      pattern: "git *",
      tool: "bash",
    });
    expect(parsePermissionPattern("edit(src/**)")).toEqual({
      pattern: "src/**",
      tool: "edit",
    });
    expect(parsePermissionPattern("read")).toEqual({ tool: "read" });
  });

  it("normalizes display-cased input into lowercase canonical form", () => {
    expect(parsePermissionPattern("Bash(Git *)")).toEqual({
      pattern: "git *",
      tool: "bash",
    });
  });

  it("rejects invalid pattern syntax with a clear error", () => {
    expect(() => parsePermissionPattern("bash(git *) extra")).toThrow(
      /invalid permission pattern/i,
    );
    expect(() => parsePermissionPattern("")).toThrow(
      /permission pattern is required/i,
    );
  });

  it("formats rules in canonical lowercase form", () => {
    expect(
      formatPermissionRule({
        decision: "allow",
        pattern: "git *",
        scope: "session",
        tool: "bash",
      }),
    ).toBe("bash(git *) -> allow");
  });
});

import { deniesDirectoryRead, matchesPermissionRule } from "./matcher.js";
it("matches directory denies against the target platform and filesystem", () => {
  const rule = {
    tool: "grep",
    decision: "deny",
    scope: "session",
    fsId: "windows",
    pattern: "..\\private\\**",
  } as const;
  const paths = {
    platform: "win32",
    caseSensitive: false,
    home: "D:\\home",
  } as const;
  expect(
    deniesDirectoryRead(
      rule,
      "grep",
      "D:\\private",
      "D:\\work",
      "windows",
      paths,
    ),
  ).toBe(true);
  expect(
    deniesDirectoryRead(
      rule,
      "grep",
      "D:\\private",
      "D:\\work",
      "different",
      paths,
    ),
  ).toBe(false);
});
it("keeps legacy allow rules local", () => {
  const rule = { tool: "read", decision: "allow", scope: "session" } as const;
  const call = {
    toolName: "read",
    category: "readonly",
    sessionId: "a",
    messageId: "msg",
    callId: "c",
    params: { file_path: "note" },
  } as const;
  expect(matchesPermissionRule(call, rule)).toBe(true);
  expect(matchesPermissionRule({ ...call, fsId: "pi" }, rule)).toBe(false);
});

it("matches Windows write denies against the resolved target", () => {
  const rule = {
    tool: "external_directory_write",
    decision: "deny",
    scope: "session",
    pattern: "D:\\private\\**",
  } as const;
  const call = {
    toolName: rule.tool,
    sessionId: "a",
    messageId: "msg",
    callId: "c",
    params: { file_path: "../private/note" },
    resolvedPath: "D:\\private\\note",
  };
  expect(matchesPermissionRule(call, rule)).toBe(true);
  expect(
    matchesPermissionRule({ ...call, resolvedPath: "D:\\other\\note" }, rule),
  ).toBe(false);
});
