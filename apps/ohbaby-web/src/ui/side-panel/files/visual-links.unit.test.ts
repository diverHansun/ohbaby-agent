// @vitest-environment jsdom
import { it, expect } from "vitest";
import { answerVisualLinks, sessionVisualTarget } from "./visual-links.js";

it("looks only at actual Markdown links in the answer, in order", () => {
  const path = "/chat/visuals/demo.html";
  const links = answerVisualLinks(
    [
      `![alt](${path}) \`[x](${path})\` [line](${path}:3)`,
      `[wrong](/chat/visuals/test.HTML) [normal](${path}) [remote](https://other/visuals/demo.html)`,
      "[two](</chat/visuals/a b.html>) [relative](visuals/a.html)",
      "~~~",
      `[code](${path})`,
      "~~~",
    ].join("\n"),
  );
  expect(links).toEqual([path, "/chat/visuals/a b.html"]);
});

it("respects session and workspace boundaries, including Windows and root ties", () => {
  const scope = { workspaceDirectory: "/work", sessionRootPath: "/chat" };
  for (const prefix of ["/work", "/chat2", "/chat/sub", "", "/chat/../other"])
    expect(
      sessionVisualTarget(prefix + "/visuals/demo.html", scope),
    ).toBeUndefined();
  expect(
    sessionVisualTarget("/chat/visuals/demo.html:42", {
      ...scope,
      workspaceDirectory: "/chat",
    }),
  ).toEqual({ path: "visuals/demo.html", line: 42 });
  expect(
    sessionVisualTarget("/chat/visuals/sub/demo.html", {
      ...scope,
      workspaceDirectory: "/chat/visuals/sub",
    }),
  ).toBeUndefined();
  expect(
    sessionVisualTarget("C:/temp/x/visuals/%E5%9B%BE.html", {
      ...scope,
      sessionRootPath: "C:\\temp\\x",
    }),
  ).toEqual({ path: "visuals/图.html" });
});

import { finishedVisualAnswer } from "./use-visual-answer.js";
import type { ViewModel } from "../../session/selectors.js";

it("joins terminal events and completed answers in either order", () => {
  const result = (outcome?: string, status?: string): string[] | undefined =>
    finishedVisualAnswer(
      {
        activeSession: {
          id: "s",
          messages: status
            ? [
                {
                  id: "m",
                  runId: "r",
                  role: "assistant",
                  status,
                  parts: [
                    { type: "text", text: "[view](/chat/visuals/a.html)" },
                  ],
                },
              ]
            : [],
        },
        reasoningByMessageId: {},
        snapshot: {
          runs: [
            {
              id: "r",
              sessionId: "s",
              outcome,
              startedAt: "2026-01-01T00:00:00Z",
              endedAt: outcome ? "2026-01-01T00:00:10Z" : undefined,
            },
          ],
          prompts: [
            {
              sessionId: "s",
              promptId: "p",
              runId: "r",
              status: "succeeded",
              createdAt: "2026-01-01T00:00:00Z",
              endedAt: "2026-01-01T00:00:10Z",
            },
          ],
        },
      } as unknown as ViewModel,
      "r",
    );
  expect(result(undefined, "completed")).toBeUndefined();
  expect(result("succeeded")).toBeUndefined();
  expect(result("succeeded", "streaming")).toBeUndefined();
  expect(result("interrupted", "completed")).toEqual([]);
  expect(result("succeeded", "completed")).toEqual(["/chat/visuals/a.html"]);
});
