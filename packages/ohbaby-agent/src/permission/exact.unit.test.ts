import { it, expect } from "vitest";
import { localPaths } from "../utils/path-canonicalize.js";
import { exactGrantKey } from "./matcher.js";
import { evaluatePermission } from "./evaluator.js";
import type { OperationFact } from "../sandbox/facts.js";
it("T03/T05/T08 binds real targets, operation, filesystem, cwd and all command targets", () => {
  const key = (
    realpath = "/a/F",
    fsId = "a",
    caseSensitive = true,
    operation: OperationFact["operation"] = "write",
    command?: string,
    cwd = "/a",
    complete = true,
  ) =>
    exactGrantKey(
      "tool",
      {
        fsId,
        cwd,
        complete,
        git: [],
        operations: [
          {
            fsId,
            operation,
            cwd,
            realpath,
            lexical: realpath,
            original: realpath,
            type: "file",
            roots: [],
            missingParents: [],
            sensitive: [],
            restrictions: [],
          },
        ],
      },
      { ...localPaths, caseSensitive },
      command,
    );
  expect(key()).toBeTruthy();
  expect(key()).not.toContain("**");
  for (const other of [
    key("/a/f"),
    key("/a/G"),
    key("/a/F", "b"),
    key("/a/F", "a", true, "read"),
  ])
    expect(other).not.toBe(key());
  expect(key("/a/f", "a", false)).toBe(key("/a/F", "a", false));
  const cmd = (file = "/a/F", command = "rm F", cwd = "/a", complete = true) =>
    key(file, "a", true, "delete", command, cwd, complete);
  expect(cmd()).not.toBe(cmd("/a/G"));
  expect(cmd()).not.toBe(cmd("/a/F", "rm f"));
  expect(cmd()).not.toBe(cmd("/a/F", "rm F", "/b"));
  expect(cmd("/a/F", "rm F", "/a", false)).toBeUndefined();
});
it("T10 explicit approval wins over host allows", () => {
  expect(
    evaluatePermission(
      {
        sessionId: "a",
        callId: "c",
        messageId: "m",
        toolName: "mcp",
        params: {},
        explicitApproval: true,
      },
      {
        level: "default",
        sessionRules: new Map([
          ["a", [{ tool: "mcp", decision: "allow", scope: "session" }]],
        ]),
      },
    ),
  ).toMatchObject({ type: "ask", rememberable: false });
});
