import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

interface Responses {
  create: string;
  select: undefined;
  initialize: undefined;
  active: string;
  accept: { promptId: string };
  wait: string;
  history: { view: string[]; history: string[]; calls: string[][] };
  gates: string[];
  shared: string[];
  pauseBefore: undefined;
  release: undefined;
  runId: string;
  steer: { status: string };
  permission: string;
  reject: undefined;
  close: undefined;
}

type Command = <K extends keyof Responses>(
  command: K,
  ...args: string[]
) => Promise<Responses[K]>;

let directory: string;
const children: ChildProcess[] = [];
const occupied = {
  code: "SESSION_OCCUPIED",
  message: "This session is running in another window.",
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ohbaby-sessions-"));
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }),
  );
  await rm(directory, { recursive: true, force: true });
});

async function open(): Promise<Command> {
  const child = fork(
    fileURLToPath(new URL("./ui-cross-process.fixture.mjs", import.meta.url)),
    [],
    {
      cwd: directory,
      execArgv: [
        "--import",
        pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
      ],
      env: {
        ...process.env,
        HOME: directory,
        TSX_TSCONFIG_PATH: fileURLToPath(
          new URL("../../../../tsconfig.base.json", import.meta.url),
        ),
        USERPROFILE: directory,
        OHBABY_DB_PATH: join(directory, "agent.db"),
        OHBABY_HOME: join(directory, "home"),
        OHBABY_STORAGE_ROOT: join(directory, "storage"),
        OHBABY_NO_UPDATE_CHECK: "1",
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  children.push(child);

  async function receive<T>(): Promise<T> {
    const [{ value, error }] = (await once(child, "message", {
      signal: AbortSignal.timeout(10000),
    })) as [{ value: T; error?: Error }];
    if (error) throw Object.assign(new Error(error.message), error);
    return value;
  }
  expect(await receive()).toBe("ready");
  return async function call<K extends keyof Responses>(
    command: K,
    ...args: string[]
  ): Promise<Responses[K]> {
    const response = receive<Responses[K]>();
    child.send({ command, args });
    return response;
  };
}

async function pair(): Promise<{ tui: Command; daemon: Command; id: string }> {
  const tui = await open();
  const id = await tui("create");
  await tui("select", id);
  const daemon = await open();
  await daemon("select", id);
  return { tui, daemon, id };
}

it("D15 refreshes both warm views and actual model context on every handoff, including after reopen", async () => {
  const { tui, daemon, id } = await pair();
  const expected: string[] = [];
  for (const side of [tui, daemon]) {
    expect(await side("history", id)).toMatchObject({ view: [], history: [] });
  }
  for (const [i, side] of [tui, daemon, tui].entries()) {
    const text = `cross-ask-${String(i)}`;
    const { promptId } = await side("accept", id, text);
    expect(await side("wait", promptId)).toBe("succeeded");
    const { view, history, calls } = await side("history", id);
    expect(calls.at(-1)).toEqual([...expected, text]);
    expected.push(text, `cross-reply-${String(i)}`);
    expect(view).toEqual(expected);
    expect(history).toEqual(expected);
  }
  await Promise.all([tui("close"), daemon("close")]);
  const reopened = await open();
  await reopened("select", id);
  expect(await reopened("history", id)).toMatchObject({
    view: expected,
    history: expected,
  });
}, 40000);

it("D15 refreshes an inactive open session when selected again, before sending anything", async () => {
  const { tui, daemon, id } = await pair();
  const seed = await daemon("accept", id, "cross-ask-seed");
  expect(await daemon("wait", seed.promptId)).toBe("succeeded");
  const initial = ["cross-ask-seed", "cross-reply-seed"];
  expect((await daemon("history", id)).view).toEqual(initial);
  const other = await daemon("create");
  await daemon("select", other);
  expect(await daemon("active")).toBe(other);

  const remote = await tui("accept", id, "cross-ask-remote");
  expect(await tui("wait", remote.promptId)).toBe("succeeded");
  await daemon("select", id);
  await daemon("initialize", id);
  const expected = [...initial, "cross-ask-remote", "cross-reply-remote"];
  expect(await daemon("history", id)).toMatchObject({
    view: expected,
    history: expected,
  });
}, 30000);

it("D14 accepts just one concurrent sender and never replays the rejected prompt", async () => {
  const { tui, daemon, id } = await pair();
  const sides = [tui, daemon];
  const results = await Promise.allSettled(
    sides.map((side, i) => side("accept", id, `cross-hold-${String(i)}`)),
  );
  const accepted = results.find((result) => result.status === "fulfilled");
  if (!accepted) throw new Error("No prompt accepted");
  const winner = results.indexOf(accepted);
  expect(results[1 - winner]).toMatchObject({
    status: "rejected",
    reason: occupied,
  });
  const owner = sides[winner];
  const peer = sides[1 - winner];
  const text = `cross-hold-${String(winner)}`;
  await expect.poll(() => owner("gates"), { timeout: 5000 }).toContain(text);
  await owner("release", text);
  expect(await owner("wait", accepted.value.promptId)).toBe("succeeded");
  const next = await peer("accept", id, "cross-ask-next");
  expect(await peer("wait", next.promptId)).toBe("succeeded");
  const context = [text, `cross-reply-${String(winner)}`, "cross-ask-next"];
  const history = [...context, "cross-reply-next"];
  expect(await peer("history", id)).toEqual({
    view: history,
    history,
    calls: [context],
  });
}, 30000);

it.each(["tui", "daemon"] as const)(
  "D14 keeps %s ownership through approvals, queued turns, Steer and the gap between turns",
  async (side) => {
    const { tui, daemon, id } = await pair();
    const [owner, peer] = side === "tui" ? [tui, daemon] : [daemon, tui];
    const blocked = (stage: string): Promise<void> =>
      expect(
        peer("accept", id, "cross-blocked-" + stage),
      ).rejects.toMatchObject(occupied);
    const approval = await owner("accept", id, "cross-approve-first");
    await expect
      .poll(() => owner("permission"), { timeout: 5000 })
      .toBeTruthy();
    await blocked("approval");
    await owner("reject", await owner("permission"));
    expect(await owner("wait", approval.promptId)).toBe("succeeded");

    const active = await owner("accept", id, "cross-hold-active");
    await expect
      .poll(() => owner("gates"), { timeout: 5000 })
      .toContain("cross-hold-active");
    await blocked("active");

    // The same backend is free to run a different session in parallel.
    const other = await peer("create");
    const parallel = await peer("accept", other, "cross-ask-other");
    expect(await peer("wait", parallel.promptId)).toBe("succeeded");

    const { promptId } = await owner("accept", id, "cross-steer-now");
    const runId = await owner("runId", active.promptId);
    expect(runId).toBeTruthy();
    await blocked("queued");
    await expect(peer("steer", promptId, runId)).rejects.toMatchObject(
      occupied,
    );
    expect(await owner("steer", promptId, runId)).toMatchObject({
      status: "steered",
    });
    await blocked("steer");

    const queued = await owner("accept", id, "cross-ask-queued");
    await owner("pauseBefore", queued.promptId);
    await owner("release", "cross-hold-active");
    await expect.poll(() => owner("gates"), { timeout: 5000 }).toContain("gap");
    await blocked("gap");
    expect(await peer("shared")).toContain(`Pending prompt ${queued.promptId}`);
    await owner("release", "gap");
    expect(await owner("wait", active.promptId)).toBe("succeeded");
    expect(await owner("wait", queued.promptId)).toBe("succeeded");

    const next = await peer("accept", id, "cross-ask-next");
    expect(await peer("wait", next.promptId)).toBe("succeeded");
    const { view, calls } = await peer("history", id);
    expect(view).toContain("cross-ask-queued");
    expect(view).toContain("cross-steer-now");
    expect(view.join(" ")).not.toMatch(/cross-blocked|cross-ask-other/);
    expect(calls.flat().join(" ")).not.toContain("cross-blocked");
  },
  30000,
);
