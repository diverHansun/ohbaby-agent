import { expect, it } from "vitest";
import {
  mergeToolExecution,
  projectToolExecution,
  type UiToolExecution,
} from "./execution.js";

const pending: UiToolExecution = {
  phase: "preparing",
  phaseStartedAt: 1,
  createdAt: 1,
  review: { round: 1, status: "reviewing" },
};

it("does not revive a settled review when the same preparation phase arrives out of order", () => {
  const done = mergeToolExecution(pending, {
    ...pending,
    review: { round: 1, status: "allowed" },
  });
  expect(mergeToolExecution(done, pending).review).toEqual(done.review);
  const changed = mergeToolExecution(done, {
    ...pending,
    review: { round: 2, status: "reviewing" },
  });
  expect(mergeToolExecution(changed, done).review).toEqual(changed.review);
});

it("clears a pending review on interruption without exposing internal preparation fields", () => {
  const review = { round: 1, status: "reviewing" as const, params: "private" };
  const ended = projectToolExecution({
    ...pending,
    phase: "ended",
    endedAt: 3,
    review,
  });
  expect(ended.review).toEqual({ round: 1, status: "cancelled" });
  expect(mergeToolExecution(ended, pending)).toEqual(ended);
});
