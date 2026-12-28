import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { MaintenanceAdmission } from "../../coordination/maintenance-admission.js";
import { SharedService, type ExitItem } from "./shared-service.js";

const desktop = { role: "desktop", key: "a".repeat(64) };
const foreground = { role: "foreground", key: "b".repeat(64) };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { readonly confirmation?: string };
}

type ReadItems = () => readonly ExitItem[] | undefined;

/** The real control routes, without a port. */
function service(...initial: ExitItem[]): {
  items: ExitItem[];
  prepareExitItems: ReturnType<typeof vi.fn<() => Promise<ReadItems>>>;
  closeAdmission: ReturnType<typeof vi.fn<() => boolean>>;
  admission: MaintenanceAdmission;
  shutdown: ReturnType<typeof vi.fn>;
  post: (action: string, body: object, signal?: AbortSignal) => Promise<Answer>;
  attach: (client: object) => Promise<Response>;
  release: (confirmation?: string, client?: object) => Promise<Answer>;
} {
  const items = initial;
  const prepareExitItems = vi.fn<() => Promise<ReadItems>>(() =>
    Promise.resolve(() => [...items]),
  );
  const closeAdmission = vi.fn(() => true);
  const admission = new MaintenanceAdmission();
  const shutdown = vi.fn();
  const shared = new SharedService({
    authToken: "bearer",
    pidToken: "owner",
    packageVersion: "0.1.27",
    admission,
    reasons: (): Promise<string[]> =>
      Promise.resolve(items.map(({ id }) => `Active ${id}`)),
    prepareExitItems,
    closeAdmission,
    shutdown,
  });
  cleanup.push(() => {
    shared.dispose();
  });
  const app = new Hono();
  shared.mount(app);
  const send = async (
    action: string,
    body: object,
    signal?: AbortSignal,
  ): Promise<Response> =>
    app.request(`/api/service/${action}`, {
      method: "POST",
      headers: { authorization: "Bearer bearer" },
      body: JSON.stringify({ pidToken: "owner", ...body }),
      signal,
    });
  const post = async (
    action: string,
    body: object,
    signal?: AbortSignal,
  ): Promise<Answer> => {
    const response = await send(action, body, signal);
    return {
      status: response.status,
      body: (await response.json()) as Answer["body"],
    };
  };
  return {
    items,
    prepareExitItems,
    closeAdmission,
    admission,
    shutdown,
    post,
    attach: (client) =>
      send("attach", { protocol: 1, packageVersion: "0.1.27", ...client }),
    release: (confirmation, client = desktop) =>
      post("release", { ...client, confirmation }),
  };
}

const run: ExitItem = { id: "run-1", category: "runs" };
const job: ExitItem = { id: "job-1", category: "backgroundJobs" };
const terminal: ExitItem = { id: "terminal-1", category: "terminals" };
const queued: ExitItem = { id: "prompt-1", category: "queued" };

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

it("stops an idle service without asking", async () => {
  const { attach, release, shutdown } = service();
  const stream = await attach(desktop);
  expect(await release()).toEqual({
    status: 200,
    body: { ok: true, stopping: true },
  });
  expect(await stream.text()).toContain('{"stopped":true}');
  await vi.waitFor(() => {
    expect(shutdown).toHaveBeenCalledOnce();
  });
});

it("shows each affected item once and stops only what was confirmed", async () => {
  const { attach, release, shutdown, items } = service(
    run,
    run,
    job,
    terminal,
    { id: "question-1", category: "interactions" },
    queued,
  );
  await attach(desktop);
  const asked = await release();
  expect(asked.status).toBe(409);
  expect(asked.body).toEqual({
    ok: false,
    busy: true,
    reasons: items.map(({ id }) => `Active ${id}`),
    confirmation: expect.any(String) as string,
    impact: {
      runs: 1,
      backgroundJobs: 1,
      terminals: 1,
      interactions: 1,
      queued: 1,
    },
  });
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
  // Work that finished while the dialog was open is no reason to ask again.
  items.splice(0, 3);
  expect((await release(asked.body.confirmation)).body).toEqual({
    ok: true,
    stopping: true,
  });
  await vi.waitFor(() => {
    expect(shutdown).toHaveBeenCalledOnce();
  });
});

it.each<{ change: string; next: ExitItem[] }>([
  { change: "a new terminal", next: [run, queued, terminal] },
  {
    change: "another run in place of the first",
    next: [{ ...run, id: "run-2" }, queued],
  },
  {
    change: "a queued message that started",
    next: [run, { ...queued, category: "runs" }],
  },
])("asks again after $change", async ({ next }) => {
  const { attach, release, shutdown, items } = service(run, queued);
  await attach(desktop);
  const first = (await release()).body.confirmation;
  items.splice(0, items.length, ...next);
  const again = await release(first);
  expect(again.status).toBe(409);
  expect(again.body).toMatchObject({ busy: true, changed: true });
  expect(again.body.confirmation).not.toBe(first);
  // The replaced answer stays void even for the work it was given for.
  items.splice(0, items.length, run, queued);
  const stale = await release(first);
  expect(stale.body).toMatchObject({ changed: true });
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
  expect((await release(stale.body.confirmation)).body.stopping).toBe(true);
});

it("asks again about work that starts by itself during the check", async () => {
  const { attach, release, shutdown, items, prepareExitItems } = service(
    run,
    queued,
  );
  await attach(desktop);
  const { confirmation } = (await release()).body;
  let finish!: () => void;
  prepareExitItems.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = (): void => {
        resolve(() => [...items]);
      };
    }),
  );
  const answer = release(confirmation);
  await vi.waitFor(() => {
    expect(prepareExitItems).toHaveBeenCalledTimes(2);
  });
  items.splice(1, 1, { ...queued, category: "runs" }, job);
  finish();
  expect(await answer).toMatchObject({
    status: 409,
    body: { changed: true, impact: { runs: 2, backgroundJobs: 1, queued: 0 } },
  });
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it("leaves no gap between the last look at the work and closing admission", async () => {
  const { attach, release, prepareExitItems, closeAdmission } = service();
  await attach(desktop);
  const order: string[] = [];
  prepareExitItems.mockResolvedValueOnce(() => {
    // The earliest moment at which any other work could run.
    queueMicrotask(() => order.push("other work"));
    order.push("read");
    return [];
  });
  closeAdmission.mockImplementationOnce(() => {
    order.push("closed");
    return true;
  });
  expect((await release()).body.stopping).toBe(true);
  expect(order).toEqual(["read", "closed", "other work"]);
});

it("never offers a confirmation for work it could not verify", async () => {
  const { attach, release, shutdown, prepareExitItems } = service(run);
  await attach(desktop);
  const { confirmation } = (await release()).body;
  prepareExitItems.mockResolvedValueOnce(() => undefined);
  const unknown = await release(confirmation);
  expect(unknown).toEqual({
    status: 409,
    body: {
      ok: false,
      busy: true,
      checkFailed: true,
      reasons: ["Active run-1"],
    },
  });
  // The failed check also voids the earlier answer.
  expect((await release(confirmation)).body).toMatchObject({ changed: true });
  prepareExitItems.mockRejectedValueOnce(new Error("database closed"));
  prepareExitItems.mockResolvedValueOnce(() => {
    throw new Error("runtime closed");
  });
  for (let i = 0; i < 2; i++) {
    const failed = await release();
    expect(failed.body).toMatchObject({ checkFailed: true });
    expect(failed.body).not.toHaveProperty("confirmation");
    expect(failed.body).not.toHaveProperty("impact");
  }
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it.each(["pending request", "activity read"])(
  "gives up on a slow %s without stopping later",
  async (slow) => {
    const { attach, release, shutdown, prepareExitItems, admission } =
      service();
    await attach(desktop);
    vi.useFakeTimers();
    let finish!: () => void;
    if (slow === "pending request") finish = admission.tryEnter() as () => void;
    else
      prepareExitItems.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = (): void => {
            resolve(() => []);
          };
        }),
      );
    const answer = release();
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await answer).body).toMatchObject({ checkFailed: true });
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(shutdown).not.toHaveBeenCalled();
    expect((await release()).body.stopping).toBe(true);
  },
);

it("does not stop for a desktop that gave up on the request", async () => {
  const { attach, post, shutdown, prepareExitItems } = service();
  await attach(desktop);
  const client = new AbortController();
  prepareExitItems.mockImplementationOnce(() => {
    client.abort();
    return Promise.resolve(() => []);
  });
  const { body } = await post("release", desktop, client.signal);
  expect(body).toMatchObject({ checkFailed: true });
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it("only disconnects the desktop once a foreground command has joined", async () => {
  const { attach, release, post, shutdown, prepareExitItems } = service(run);
  const stream = await attach(desktop);
  const { confirmation } = (await release()).body;
  await attach(foreground);
  prepareExitItems.mockClear();
  expect(await release(confirmation)).toEqual({
    status: 200,
    body: { ok: true, detached: true },
  });
  expect(await stream.text()).not.toContain("stopped");
  expect(prepareExitItems).not.toHaveBeenCalled();
  expect(
    (await post("status", { mode: "desktop-exit", key: desktop.key })).body,
  ).toMatchObject({
    desktop: false,
    foreground: true,
    desktopAttached: false,
  });
  // The lost answer may be retried, but never against the shared service.
  expect((await release(confirmation)).status).toBe(403);
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it("does not carry an answer over to another desktop connection", async () => {
  const { attach, release, post, shutdown } = service(run);
  const stream = await attach(desktop);
  const { confirmation } = (await release()).body;
  await stream.body?.cancel();
  const replacement = { role: "desktop", key: "c".repeat(64) };
  expect((await attach(replacement)).status).toBe(200);
  expect((await release(confirmation)).status).toBe(403);
  expect((await release(confirmation, replacement)).body).toMatchObject({
    changed: true,
    impact: { runs: 1 },
  });
  const attached = async (key?: string): Promise<Answer> =>
    post("status", { mode: "desktop-exit", key });
  expect((await attached(desktop.key)).body.desktopAttached).toBe(false);
  expect((await attached(replacement.key)).body.desktopAttached).toBe(true);
  // A malformed question must not read as "no longer attached".
  expect((await attached()).status).toBe(400);
  expect((await post("status", {})).body).not.toHaveProperty("desktopAttached");
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it("does not act on a desktop that disconnected during the check", async () => {
  const { attach, release, shutdown, prepareExitItems } = service();
  const stream = await attach(desktop);
  prepareExitItems.mockImplementationOnce(async (): Promise<ReadItems> => {
    await stream.body?.cancel();
    return () => [];
  });
  expect((await release()).body).toMatchObject({ checkFailed: true });
  await settle();
  expect(shutdown).not.toHaveBeenCalled();
});

it("marks only a passing check as worth another attach", async () => {
  const { attach, release, prepareExitItems } = service();
  await attach(desktop);
  let finish!: (read: ReadItems) => void;
  prepareExitItems.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const answer = release();
  await vi.waitFor(() => {
    expect(prepareExitItems).toHaveBeenCalled();
  });
  const refused = await attach(foreground);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ ok: false, checking: true });
  const outdated = await attach({ ...foreground, packageVersion: "0.1.26" });
  expect(await outdated.json()).toEqual({ ok: false });
  finish(() => []);
  expect((await answer).body.stopping).toBe(true);
  expect(await (await attach(foreground)).json()).toEqual({ ok: false });
});
