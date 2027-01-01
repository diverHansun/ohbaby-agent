import { Text } from "ink";
import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UiPromptSubmission, UiRun } from "ohbaby-sdk";
import type { TerminalClient } from "../store/snapshot.js";
import { useSeenReport } from "./use-seen-report.js";

type Props = Parameters<typeof useSeenReport>[0];

const at = (ms: number): string => new Date(ms).toISOString();
const run = (
  sessionId: string,
  ms: number,
  outcome: UiRun["outcome"] = "succeeded",
): UiRun => ({
  id: `${sessionId}-${String(ms)}`,
  sessionId,
  outcome,
  status: { kind: "idle" },
  startedAt: at(0),
  endedAt: at(ms),
  updatedAt: at(ms),
});
const failedPrompt = (sessionId: string, ms: number): UiPromptSubmission => ({
  promptId: "p",
  clientRequestId: "c",
  scopeKey: "/repo",
  sessionId,
  userMessageId: "m",
  text: "hi",
  status: "failed",
  createdAt: at(0),
  updatedAt: at(ms),
  endedAt: at(ms),
});

const report = vi.fn<NonNullable<TerminalClient["markSessionSeen"]>>();
const client = { markSessionSeen: report };
let app: ReturnType<typeof render>;
let props: Props;

function Probe(input: Props): ReactElement {
  useSeenReport(input);
  return <Text>chat</Text>;
}
async function update(next: Partial<Props>): Promise<void> {
  props = { ...props, ...next };
  app.rerender(<Probe {...props} />);
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const calls = (): unknown[] =>
  report.mock.calls.map(([{ sessionId, endedAt }]) => [sessionId, endedAt]);

beforeEach(() => {
  report.mockReset().mockResolvedValue(undefined);
  props = { client, sessionId: null, runs: [], prompts: [], watching: true };
  app = render(<Probe {...props} />);
});
afterEach(() => {
  app.unmount();
});

it("reports an opened chat and each later reply once", async () => {
  await update({ sessionId: "a", runs: [run("a", 1_000)] });
  await update({ runs: [run("a", 1_000)] });
  expect(calls()).toEqual([["a", at(1_000)]]);
  await update({ runs: [run("a", 1_000), run("a", 2_000, "failed")] });
  await update({
    runs: [run("a", 2_000, "failed"), run("a", 3_000, "interrupted")],
  });
  expect(calls()).toEqual([
    ["a", at(1_000)],
    ["a", at(2_000)],
  ]);
  await update({ sessionId: "b", runs: [run("b", 500)] });
  await update({ sessionId: "a", runs: [run("a", 2_000, "failed")] });
  expect(calls()).toHaveLength(3);
});

it("waits until the chat is being watched", async () => {
  await update({ sessionId: "a", runs: [run("a", 1_000)], watching: false });
  expect(calls()).toEqual([]);
  await update({ watching: true });
  expect(calls()).toEqual([["a", at(1_000)]]);
});

it("covers a turn that failed too early to be among the runs", async () => {
  await update({
    sessionId: "a",
    runs: [run("a", 1_000)],
    prompts: [failedPrompt("a", 2_000), failedPrompt("b", 9_000)],
  });
  expect(calls()).toEqual([["a", at(2_000)]]);
});

it("swallows a refusal and tries again when the chat is next watched", async () => {
  report.mockRejectedValueOnce(new Error("no such method"));
  await update({ sessionId: "a", runs: [run("a", 1_000)] });
  await update({ runs: [run("a", 1_000)] });
  expect(calls()).toHaveLength(1);
  await update({ watching: false });
  await update({ watching: true });
  expect(calls()).toHaveLength(2);
});

it("does nothing with a client that keeps no read marks", async () => {
  await update({ client: {}, sessionId: "a", runs: [run("a", 1_000)] });
  expect(app.lastFrame()).toContain("chat");
});
