import { describe, expect, it, vi } from "vitest";
import {
  SESSION_OCCUPIED_ERROR_CODE,
  SESSION_OCCUPIED_MESSAGE,
  type UiEvent,
} from "ohbaby-sdk";
import { SessionOwnership } from "./session-ownership.js";

const occupied = {
  code: SESSION_OCCUPIED_ERROR_CODE,
  message: SESSION_OCCUPIED_MESSAGE,
};
const ok = (): Promise<string> => Promise.resolve("ok");
const at = "2026-12-23T00:00:00Z";

function prompt(
  status: "queued" | "running" | "retained" | "succeeded" | "cancelled",
  promptId = "p",
): UiEvent {
  return {
    type: "prompt.updated",
    prompt: {
      promptId,
      clientRequestId: promptId,
      scopeKey: "scope",
      sessionId: "s",
      userMessageId: `message-${promptId}`,
      text: promptId,
      status,
      createdAt: at,
      updatedAt: at,
    },
  };
}
function run(kind: "running" | "idle"): UiEvent {
  return {
    type: "run.updated",
    run: {
      id: "r",
      sessionId: "s",
      status: kind === "idle" ? { kind } : { kind, runId: "r" },
      startedAt: at,
      updatedAt: at,
    },
  };
}
function goal(status: "active" | "paused"): UiEvent {
  return {
    type: "goal.updated",
    sessionId: "s",
    goal: { status, objective: "x", turnsUsed: 0, wallClockMs: 0 },
  };
}
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("SessionOwnership", () => {
  it.each([
    ["queued prompt", prompt("queued"), prompt("cancelled")],
    ["running prompt", prompt("running"), prompt("succeeded")],
    ["run", run("running"), run("idle")],
    ["active goal between turns", goal("active"), goal("paused")],
  ])(
    "holds the session for its operator during a %s",
    async (_, start, end) => {
      const ownership = new SessionOwnership();
      await ownership.operate("a", "s", ok);
      expect(ownership.isOccupiedFor("b", "s")).toBe(false);
      ownership.observe(start);
      expect(ownership.isOccupiedFor("a", "s")).toBe(false);
      expect(ownership.isOccupiedFor("b", "s")).toBe(true);
      const operation = vi.fn(ok);
      await expect(
        ownership.operate("b", "s", operation),
      ).rejects.toMatchObject(occupied);
      expect(operation).not.toHaveBeenCalled();
      await expect(ownership.operate("b", "other", ok)).resolves.toBe("ok");
      await expect(ownership.operate("a", "s", ok)).resolves.toBe("ok");
      ownership.observe(end);
      await expect(ownership.operate("b", "s", ok)).resolves.toBe("ok");
    },
  );

  it("does not hold a session for retained prompts, which never run by themselves", async () => {
    const ownership = new SessionOwnership();
    await ownership.operate("a", "s", ok);
    ownership.observe(prompt("queued"));
    ownership.observe(prompt("retained"));
    expect(ownership.isOccupiedFor("b", "s")).toBe(false);
  });

  it("keeps the session between a finished run and the next queued prompt", async () => {
    const ownership = new SessionOwnership();
    await ownership.operate("a", "s", ok);
    ownership.observe(prompt("running", "p1"));
    ownership.observe(run("running"));
    ownership.observe(prompt("queued", "p2"));
    ownership.observe(run("idle"));
    ownership.observe(prompt("succeeded", "p1"));
    expect(ownership.isOccupiedFor("b", "s")).toBe(true);
  });

  it("gives a released session to the first accepted operation only", async () => {
    const ownership = new SessionOwnership();
    await ownership.operate("a", "s", ok);
    ownership.observe(run("running"));
    ownership.release("a");
    expect(ownership.isOccupiedFor("b", "s")).toBe(false);

    // An invalid request is first in line but must not win the session.
    const results = await Promise.allSettled([
      ownership.operate("b", "s", () => Promise.reject(new Error("invalid"))),
      ownership.operate("c", "s", ok),
      ownership.operate("d", "s", ok),
    ]);
    expect(results).toMatchObject([
      { status: "rejected", reason: { message: "invalid" } },
      { status: "fulfilled" },
      { status: "rejected", reason: occupied },
    ]);
    // The original client came back too late.
    await expect(ownership.operate("a", "s", ok)).rejects.toMatchObject(
      occupied,
    );
  });

  it("does not give the session to an operation that reports a refusal", async () => {
    const ownership = new SessionOwnership();
    ownership.observe(run("running"));
    await ownership.operate("a", "s", ok, { accepted: () => false });
    await expect(ownership.operate("b", "s", ok)).resolves.toBe("ok");
    expect(ownership.isOccupiedFor("a", "s")).toBe(true);
  });

  it("does not return the session to a client that left during its own request", async () => {
    const ownership = new SessionOwnership();
    const gate = deferred();
    const late = ownership.operate("a", "s", () => {
      ownership.observe(prompt("running"));
      return gate.promise;
    });
    ownership.release("a");
    const next = ownership.operate("b", "s", ok);
    gate.resolve();
    await late;
    await expect(next).resolves.toBe("ok");
    expect(ownership.isOccupiedFor("a", "s")).toBe(true);
  });

  it("credits work started by a request whose response was lost to its sender", async () => {
    const ownership = new SessionOwnership();
    await ownership.operate("b", "s", ok);
    await expect(
      ownership.operate("a", "s", () => {
        ownership.observe(prompt("queued"));
        return Promise.reject(new Error("response lost"));
      }),
    ).rejects.toThrow("response lost");
    expect(ownership.isOccupiedFor("a", "s")).toBe(false);
    expect(ownership.isOccupiedFor("b", "s")).toBe(true);
  });

  it("treats a long operation as work and refuses others without waiting", async () => {
    const ownership = new SessionOwnership();
    const gate = deferred();
    const compaction = ownership.operate("a", "s", () => gate.promise, {
      long: true,
    });
    await expect(ownership.operate("b", "s", ok)).rejects.toMatchObject(
      occupied,
    );
    ownership.release("a");
    await expect(ownership.operate("b", "s", ok)).resolves.toBe("ok");
    gate.resolve();
    await compaction;
  });

  it("reports a change of holder once", async () => {
    const changed = vi.fn();
    const ownership = new SessionOwnership(changed);
    await ownership.operate("a", "s", ok);
    expect(changed).not.toHaveBeenCalled();
    ownership.observe(run("running"));
    ownership.observe(run("running"));
    expect(changed).toHaveBeenCalledTimes(1);
    ownership.release("a");
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
