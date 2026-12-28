import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProcessMatch } from "ohbaby-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectDaemon,
  inspectInstallation,
  inspectInstallationRecords,
  legacyShutdownReportPath,
  waitForDaemon,
  type InspectDaemonOptions,
} from "./startup-records.js";

const SECRET = "fixture-secret";
let directory: string;
let paths: Pick<InspectDaemonOptions, "pidPath" | "statePath">;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ohbaby-startup-records-"));
  paths = {
    pidPath: join(directory, "daemon.pid"),
    statePath: join(directory, "daemon-state.json"),
  };
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

// "a" and "b" are two runs with their own PIDs. "own" is this live process.
type Run = "a" | "b" | "own";
const pids = { a: 9_001, b: 9_002, own: process.pid } as const;
const lockOf = (run: Run, extra: object = {}): string =>
  JSON.stringify({
    pid: pids[run],
    startedAt: 1,
    token: run,
    startToken: `linux:boot:${run}`,
    ...extra,
  });
const stateOf = (run: Run, status: string, extra: object = {}): string =>
  JSON.stringify({
    pid: pids[run],
    pidToken: run,
    startToken: `linux:boot:${run}`,
    status,
    updatedAt: 1,
    ...(status === "running"
      ? { host: "127.0.0.1", port: 4096, authToken: SECRET }
      : {}),
    ...extra,
  });
const matching =
  (matches: Partial<Record<Run, ProcessMatch>>) =>
  ({ pid }: { readonly pid: number }): Promise<ProcessMatch> => {
    const run = (Object.keys(pids) as Run[]).find((key) => pids[key] === pid);
    return Promise.resolve((run && matches[run]) ?? "unverified");
  };

describe("installation rechecks", () => {
  it("uses the remaining wait time when the original service finishes", async () => {
    await writeFile(paths.statePath, stateOf("a", "stopped"));
    const matchProcess = vi
      .fn(matching({ a: "gone" }))
      .mockResolvedValueOnce("same");
    const result = await inspectInstallationRecords({
      ...paths,
      matchProcess,
      waitMs: 2500,
    });
    expect(result.kind).toBe("notice");
  });

  it("keeps the instance token in legacy report filenames private", async () => {
    await writeFile(
      paths.statePath,
      stateOf("a", "stopped", { pidToken: SECRET }),
    );
    await writeFile(legacyShutdownReportPath(paths.statePath, SECRET), "{");
    const result = await inspectInstallationRecords({
      ...paths,
      matchProcess: matching({ a: "gone" }),
    });
    expect(result.kind).toBe("blocked");
    expect(result.reason).not.toContain(SECRET);
  });
});

describe("inspectDaemon", () => {
  it.each<{
    name: string;
    lock?: Run;
    state?: [Run, string];
    legacy?: boolean;
    matches?: Partial<Record<Run, ProcessMatch>>;
    expected: "vacant" | "ready" | "busy" | "identity";
  }>([
    { name: "no records", expected: "vacant" },
    // One run left both files.
    {
      name: "a verified service",
      lock: "a",
      state: ["a", "running"],
      matches: { a: "same" },
      expected: "ready",
    },
    {
      name: "a killed service or a reused PID",
      lock: "a",
      state: ["a", "running"],
      matches: { a: "gone" },
      expected: "vacant",
    },
    {
      name: "a service that cannot be verified",
      lock: "a",
      state: ["a", "running"],
      expected: "identity",
    },
    {
      name: "a verified service that is stopping",
      lock: "a",
      state: ["a", "stopping"],
      matches: { a: "same" },
      expected: "busy",
    },
    // Only one file.
    {
      name: "a verified start without a state yet",
      lock: "a",
      matches: { a: "same" },
      expected: "busy",
    },
    {
      name: "a stale lock alone",
      lock: "a",
      matches: { a: "gone" },
      expected: "vacant",
    },
    { name: "an unverified lock alone", lock: "a", expected: "identity" },
    {
      name: "a live service that lost its lock",
      state: ["a", "running"],
      matches: { a: "same" },
      expected: "identity",
    },
    {
      name: "a running state with an unverified PID",
      state: ["a", "running"],
      expected: "identity",
    },
    {
      name: "a crashed run without a lock",
      state: ["a", "running"],
      matches: { a: "gone" },
      expected: "vacant",
    },
    {
      name: "a stopped service still exiting",
      state: ["a", "stopped"],
      matches: { a: "same" },
      expected: "busy",
    },
    {
      name: "a normal stop by an older version",
      state: ["a", "stopped"],
      legacy: true,
      expected: "vacant",
    },
    {
      name: "an unverified crash by an older version",
      state: ["a", "crashed"],
      legacy: true,
      expected: "identity",
    },
    {
      name: "a stop whose marker cannot be checked",
      state: ["a", "stopped"],
      expected: "identity",
    },
    // Two runs.
    {
      name: "two runs that both exited",
      lock: "a",
      state: ["b", "running"],
      matches: { a: "gone", b: "gone" },
      expected: "vacant",
    },
    {
      name: "a stale lock beside a live service",
      lock: "a",
      state: ["b", "running"],
      matches: { a: "gone", b: "same" },
      expected: "identity",
    },
    {
      name: "a stale lock beside an unverified run",
      lock: "a",
      state: ["b", "stopped"],
      matches: { a: "gone" },
      expected: "identity",
    },
    {
      name: "a new holder beside a killed run",
      lock: "a",
      state: ["b", "running"],
      matches: { a: "same", b: "gone" },
      expected: "busy",
    },
    {
      name: "a new holder beside a finished run with a busy PID",
      lock: "a",
      state: ["b", "stopped"],
      matches: { a: "same" },
      expected: "busy",
    },
    {
      name: "a new holder beside another possible service",
      lock: "a",
      state: ["b", "running"],
      matches: { a: "same" },
      expected: "identity",
    },
    {
      name: "an unverified holder beside an exited run",
      lock: "a",
      state: ["b", "running"],
      matches: { b: "gone" },
      expected: "identity",
    },
  ])(
    "$name: $expected",
    async ({ lock, state, legacy, matches = {}, expected }) => {
      const extra = legacy ? { startToken: undefined } : {};
      if (lock) await writeFile(paths.pidPath, lockOf(lock, extra));
      if (state) await writeFile(paths.statePath, stateOf(...state, extra));
      const found = inspectDaemon({
        ...paths,
        matchProcess: matching(matches),
      });
      if (expected === "identity")
        await expect(found).rejects.toMatchObject({
          startupReason: "identity",
        });
      else await expect(found).resolves.toMatchObject({ kind: expected });
    },
  );

  it("rejects conflicting tokens on the same live process", async () => {
    await writeFile(paths.pidPath, lockOf("a"));
    await writeFile(
      paths.statePath,
      stateOf("a", "running", { pidToken: "different" }),
    );
    await expect(
      inspectDaemon({ ...paths, matchProcess: matching({ a: "same" }) }),
    ).rejects.toMatchObject({ startupReason: "identity" });
  });

  it("recognizes a new holder that received the PID of a killed run", async () => {
    await writeFile(paths.pidPath, lockOf("a"));
    await writeFile(
      paths.statePath,
      stateOf("a", "running", { pidToken: "older", startToken: undefined }),
    );
    await expect(
      inspectDaemon({
        ...paths,
        matchProcess: ({ startToken }) =>
          Promise.resolve(startToken ? "same" : "unverified"),
      }),
    ).resolves.toMatchObject({ kind: "busy", pid: pids.a });
  });

  it("refuses one run whose two files name different processes", async () => {
    await writeFile(paths.pidPath, lockOf("a"));
    await writeFile(
      paths.statePath,
      stateOf("a", "running", { startToken: "linux:boot:other" }),
    );
    await expect(
      inspectDaemon({
        ...paths,
        matchProcess: ({ startToken }) =>
          Promise.resolve(startToken === "linux:boot:a" ? "same" : "gone"),
      }),
    ).rejects.toMatchObject({ startupReason: "identity" });
  });

  it("trusts its own child without a marker, but only while it runs", async () => {
    const plain = { startToken: undefined };
    await writeFile(paths.pidPath, lockOf("a", plain));
    await writeFile(paths.statePath, stateOf("a", "running", plain));
    let running = true;
    const launched = { pid: pids.a, token: "a", isRunning: () => running };
    const options = { ...paths, matchProcess: matching({}) };
    await expect(
      inspectDaemon({ ...options, launched }),
    ).resolves.toMatchObject({ kind: "ready" });
    // The same numbers prove nothing about a run with another token.
    await expect(
      inspectDaemon({ ...options, launched: { ...launched, token: "b" } }),
    ).rejects.toMatchObject({ startupReason: "identity" });
    running = false;
    await expect(inspectDaemon({ ...options, launched })).rejects.toMatchObject(
      { startupReason: "identity" },
    );
  });

  it.each([
    ["daemon.pid", ""],
    ["daemon.pid", '{"pid":9001,"token":"fixture-secret"'],
    ["daemon.pid", '{"pid":0,"startedAt":1,"token":"a"}'],
    ["daemon-state.json", "{}"],
    ["daemon-state.json", "null"],
    ["daemon-state.json", '{"status":"running","authToken":"fixture-secret'],
    // The PID may still be live, so losing the connection fields is no excuse.
    ["daemon-state.json", '{"status":"running","pid":9001,"updatedAt":1}'],
    ["daemon-state.json", '{"status":"stopping","updatedAt":1}'],
    ["daemon-state.json", '{"status":"stopped","updatedAt":1,"pid":"9001"}'],
  ])("reports a damaged %s without its contents: %s", async (name, raw) => {
    // The other file names an exited run, which must not excuse the damage.
    if (name === "daemon.pid")
      await writeFile(paths.statePath, stateOf("b", "running"));
    else await writeFile(paths.pidPath, lockOf("b"));
    await writeFile(join(directory, name), raw);
    const error: unknown = await inspectDaemon({
      ...paths,
      matchProcess: matching({ a: "gone", b: "gone" }),
    }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ startupReason: "record", fileName: name });
    expect(
      JSON.stringify([error, String(error), (error as Error).cause]),
    ).not.toContain("secret");
    expect(await readFile(join(directory, name), "utf8")).toBe(raw);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "distinguishes a denied read from a damaged record",
    async () => {
      await writeFile(paths.statePath, stateOf("a", "running"));
      await chmod(paths.statePath, 0);
      await expect(
        inspectDaemon({ ...paths, matchProcess: matching({ a: "gone" }) }),
      ).rejects.toMatchObject({
        startupReason: "record",
        fileName: "daemon-state.json",
        message: expect.stringMatching(/permission denied/i) as string,
      });
    },
  );

  it("accepts older records and unknown extra fields", async () => {
    const legacy = { startToken: undefined, someday: { added: true } };
    await writeFile(paths.pidPath, lockOf("a", legacy));
    await writeFile(paths.statePath, stateOf("a", "running", legacy));
    await expect(
      inspectDaemon({ ...paths, matchProcess: matching({ a: "gone" }) }),
    ).resolves.toMatchObject({ kind: "vacant" });
    await rm(paths.pidPath);
    await writeFile(paths.statePath, '{"status":"stopped","updatedAt":1}');
    await expect(
      inspectDaemon({ ...paths, matchProcess: matching({}) }),
    ).resolves.toMatchObject({ kind: "vacant" });
  });

  it("drops a conflict that disappears on the second read", async () => {
    // The service releases its lock between the reads of the two files.
    await writeFile(paths.statePath, stateOf("a", "running"));
    const matchProcess = vi.fn(async () => {
      await writeFile(paths.statePath, stateOf("a", "stopped"));
      return matchProcess.mock.calls.length > 1 ? "gone" : "same";
    });
    await expect(
      inspectDaemon({ ...paths, matchProcess }),
    ).resolves.toMatchObject({ kind: "vacant" });
  });
});

describe("waitForDaemon", () => {
  const own = matching({ own: "same", a: "gone", b: "gone" });

  it("rereads both files, so a replaced lock leads to the new service", async () => {
    await writeFile(paths.pidPath, lockOf("own", { token: "first" }));
    await writeFile(paths.statePath, stateOf("a", "running"));
    const waiting = waitForDaemon({ ...paths, matchProcess: own });
    await delay(80);
    await writeFile(paths.pidPath, lockOf("own"));
    await delay(80);
    await writeFile(paths.statePath, stateOf("own", "running"));
    await expect(waiting).resolves.toMatchObject({ pidToken: "own" });
  });

  it("queries the system once while nothing changes", async () => {
    await writeFile(paths.pidPath, lockOf("own"));
    const matchProcess = vi.fn(own);
    const attempt = new AbortController();
    const waiting = waitForDaemon({
      ...paths,
      matchProcess,
      signal: attempt.signal,
    });
    const reason = new Error("deadline");
    const ended = expect(waiting).rejects.toBe(reason);
    await delay(300);
    attempt.abort(reason);
    await ended;
    expect(matchProcess).toHaveBeenCalledOnce();
  });

  it("rechecks an unchanged lock when the PID was reused between polls", async () => {
    await writeFile(paths.pidPath, lockOf("own"));
    const matchProcess = vi
      .fn(own)
      .mockResolvedValueOnce("same")
      .mockResolvedValue("gone");
    await expect(
      waitForDaemon({
        ...paths,
        matchProcess,
        signal: AbortSignal.timeout(4000),
      }),
    ).resolves.toBeUndefined();
  });

  it("reports a lasting damaged record instead of waiting for it", async () => {
    await writeFile(paths.pidPath, lockOf("own"));
    await writeFile(paths.statePath, "{");
    const started = performance.now();
    await expect(
      waitForDaemon({ ...paths, matchProcess: own }),
    ).rejects.toMatchObject({ startupReason: "record" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("does not turn an interrupted system query into a conflict", async () => {
    await writeFile(paths.pidPath, lockOf("a"));
    const attempt = new AbortController();
    const reason = new Error("deadline");
    await expect(
      waitForDaemon({
        ...paths,
        matchProcess: () => {
          attempt.abort(reason);
          return Promise.resolve("unverified");
        },
        signal: attempt.signal,
      }),
    ).rejects.toBe(reason);
  });
});

describe("inspectInstallation", () => {
  let server: string;
  const file = (name: string): string => join(server, name);
  const check = (
    matches: Partial<Record<Run, ProcessMatch>> = {},
    waitMs?: number,
  ): ReturnType<typeof inspectInstallation> =>
    inspectInstallation({
      home: directory,
      matchProcess: matching(matches),
      waitMs,
    });
  const reportOf = (run: Run, status: string, extra: object = {}): string =>
    JSON.stringify({
      pid: pids[run],
      pidToken: run,
      recordedAt: 1,
      cleanup: { status, errors: [SECRET] },
      ...extra,
    });
  const writeReport = (raw: string): Promise<void> =>
    writeFile(file("daemon-shutdown.json"), raw);
  const writeLegacyReport = (run: Run, raw: string): Promise<void> =>
    writeFile(file(`daemon-state.json.shutdown-${run}.json`), raw);

  beforeEach(async () => {
    server = join(directory, "server");
    await mkdir(server);
  });

  const exited = { a: "gone", b: "gone" } as const;
  it.each<{
    name: string;
    lock?: Run;
    state?: [Run, string];
    report?: [Run, string];
    legacyReport?: [Run, string];
    matches?: Partial<Record<Run, ProcessMatch>>;
    legacy?: boolean;
    expected: "clear" | "notice" | "risk" | "blocked";
  }>([
    // No service on record. A report alone never names a process to check.
    { name: "a first install", expected: "clear" },
    {
      name: "only a confirmed report",
      report: ["a", "confirmed"],
      expected: "clear",
    },
    {
      name: "only an unconfirmed report",
      report: ["a", "unconfirmed"],
      expected: "risk",
    },
    // One service that has exited.
    ...(["running", "stopped"] as const).flatMap((status) => [
      {
        name: `a confirmed ${status} service`,
        state: ["a", status] as [Run, string],
        report: ["a", "confirmed"] as [Run, string],
        matches: exited,
        expected: "clear" as const,
      },
      {
        name: `a ${status} service without a report`,
        state: ["a", status] as [Run, string],
        matches: exited,
        expected: "notice" as const,
      },
      {
        name: `a ${status} service beside another confirmed report`,
        state: ["a", status] as [Run, string],
        report: ["b", "confirmed"] as [Run, string],
        matches: exited,
        expected: "notice" as const,
      },
      {
        name: `a ${status} service with an unconfirmed report`,
        state: ["a", status] as [Run, string],
        report: ["a", "unconfirmed"] as [Run, string],
        matches: exited,
        expected: "risk" as const,
      },
      {
        name: `a ${status} service beside another unconfirmed report`,
        state: ["a", status] as [Run, string],
        report: ["b", "unconfirmed"] as [Run, string],
        matches: exited,
        expected: "risk" as const,
      },
    ]),
    {
      name: "a killed service that left its lock",
      lock: "a",
      state: ["a", "running"],
      matches: exited,
      expected: "notice",
    },
    {
      name: "a matching report in the older format",
      state: ["a", "stopped"],
      report: ["b", "unconfirmed"],
      legacyReport: ["a", "confirmed"],
      matches: exited,
      expected: "clear",
    },
    {
      name: "a crash without a report",
      state: ["a", "crashed"],
      matches: exited,
      expected: "risk",
    },
    {
      name: "an interrupted stop without a report",
      lock: "a",
      state: ["a", "stopping"],
      report: ["b", "confirmed"],
      matches: exited,
      expected: "risk",
    },
    // Incomplete or mixed records need every recorded process to be gone.
    {
      name: "a stale lock alone, even with a confirmed report",
      lock: "a",
      report: ["a", "confirmed"],
      matches: exited,
      expected: "risk",
    },
    {
      name: "two exited services, even with a confirmed report",
      lock: "a",
      state: ["b", "stopped"],
      report: ["b", "confirmed"],
      matches: exited,
      expected: "risk",
    },
    {
      name: "two services of which one is unverified",
      lock: "a",
      state: ["b", "stopped"],
      matches: { a: "gone" },
      expected: "blocked",
    },
    {
      name: "a starting service",
      lock: "a",
      matches: { a: "same" },
      expected: "blocked",
    },
    { name: "an unverified lock", lock: "a", expected: "blocked" },
    // A service that may still be there.
    {
      name: "a verified running service",
      lock: "a",
      state: ["a", "running"],
      matches: { a: "same" },
      expected: "blocked",
    },
    {
      name: "a running service that lost its lock",
      state: ["a", "running"],
      matches: { a: "same" },
      expected: "blocked",
    },
    {
      name: "a confirmed stop whose process has not exited",
      state: ["a", "stopped"],
      report: ["a", "confirmed"],
      matches: { a: "same" },
      expected: "blocked",
    },
    {
      name: "a confirmed older stop under a PID that is in use",
      state: ["a", "stopped"],
      report: ["a", "confirmed"],
      legacy: true,
      expected: "blocked",
    },
  ])(
    "$name: $expected",
    async ({ lock, state, report, legacyReport, legacy, ...rest }) => {
      const extra = legacy ? { startToken: undefined } : {};
      if (lock) await writeFile(file("daemon.pid"), lockOf(lock, extra));
      if (state)
        await writeFile(file("daemon-state.json"), stateOf(...state, extra));
      if (report) await writeReport(reportOf(...report));
      if (legacyReport)
        await writeLegacyReport(legacyReport[0], reportOf(...legacyReport));
      const before = await readdir(server);
      const found = await check(rest.matches);
      expect(found.kind).toBe(rest.expected);
      expect(found.reason === undefined).toBe(rest.expected === "clear");
      expect(JSON.stringify(found)).not.toContain(SECRET);
      expect(await readdir(server)).toEqual(before);
    },
  );

  it.each([
    ["the same token under two PIDs", { pid: pids.b }, {}],
    [
      "two creation markers for one run",
      {},
      { startToken: "linux:boot:other" },
    ],
    ["a state without its token", {}, { pidToken: undefined }],
    ["a finished state without a PID beside a lock", {}, { pid: undefined }],
  ])("blocks %s, even after every exit", async (_name, lock, state) => {
    await writeFile(file("daemon.pid"), lockOf("a", lock));
    await writeFile(file("daemon-state.json"), stateOf("a", "stopped", state));
    await writeReport(reportOf("a", "confirmed"));
    expect((await check(exited)).kind).toBe("blocked");
  });

  it("accepts the oldest finished state, which had no PID", async () => {
    await writeFile(
      file("daemon-state.json"),
      '{"status":"stopped","updatedAt":1}',
    );
    expect((await check()).kind).toBe("notice");
  });

  it.each([
    ["a truncated report", '{"pid":9001,"pidToken":"fixture-secret'],
    ["an empty report", ""],
    ["an unknown result", reportOf("a", "maybe")],
    ["another PID with the same token", reportOf("a", "confirmed", { pid: 7 })],
  ])("blocks %s instead of treating it as absent", async (_name, raw) => {
    await writeFile(file("daemon-state.json"), stateOf("a", "running"));
    await writeReport(raw);
    const fixed = await check(exited);
    expect(fixed).toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining("daemon-shutdown.json") as string,
    });
    expect(JSON.stringify(fixed)).not.toContain("secret");
    expect(await readFile(file("daemon-shutdown.json"), "utf8")).toBe(raw);
    await rm(file("daemon-shutdown.json"));
    await writeLegacyReport("a", raw);
    expect((await check(exited)).kind).toBe("blocked");
  });

  it("changes its fingerprint with the lock, state or report", async () => {
    await writeFile(file("daemon-state.json"), stateOf("a", "stopped"));
    const seen = [await check(exited)];
    expect(await check(exited)).toEqual(seen[0]);
    await writeReport(reportOf("b", "confirmed"));
    seen.push(await check(exited));
    await writeReport(reportOf("b", "confirmed", { recordedAt: 2 }));
    seen.push(await check(exited));
    await writeFile(file("daemon.pid"), lockOf("a"));
    seen.push(await check(exited));
    await writeFile(file("daemon-state.json"), stateOf("a", "running"));
    seen.push(await check(exited));
    expect(new Set(seen.map(({ fingerprint }) => fingerprint)).size).toBe(5);
  });

  // The new App compares its own result with the one the old App saved. If this
  // text has to change, the first update across that change skips the CLI.
  it("keeps the fingerprint of a clean stop the same across versions", async () => {
    // Every field that a service leaves behind, in the order it writes them.
    await writeFile(
      file("daemon-state.json"),
      '{"status":"stopped","pid":9001,"pidToken":"a","startToken":"linux:boot:a","startedAt":1,"updatedAt":2}',
    );
    await writeReport(
      '{"pid":9001,"pidToken":"a","recordedAt":3,"cleanup":{"status":"confirmed","errors":[]}}',
    );
    // Lock, state, shutdown report and the older report of this run.
    const hashed =
      '[null,{"pid":9001,"pidToken":"a","startToken":"linux:boot:a","startedAt":1,"status":"stopped","updatedAt":2},' +
      '{"pid":9001,"pidToken":"a","recordedAt":3,"cleanup":{"status":"confirmed","errors":[]}},null]';
    expect(await check(exited)).toEqual({
      kind: "clear",
      fingerprint: createHash("sha256").update(hashed).digest("hex"),
    });
  });

  it("waits for a finishing service and then believes its last records", async () => {
    // This live process stands in for the service; `present` decides its exit.
    let present = true;
    await writeFile(file("daemon.pid"), lockOf("own"));
    await writeFile(file("daemon-state.json"), stateOf("own", "stopping"));
    const matchProcess = (): Promise<ProcessMatch> =>
      Promise.resolve(present ? "same" : "gone");
    const options = { home: directory, matchProcess };
    await expect(inspectInstallation(options)).resolves.toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining("shutting down") as string,
    });
    const waiting = inspectInstallation({ ...options, waitMs: 12_000 });
    await delay(80);
    await writeFile(file("daemon-state.json"), stateOf("own", "stopped"));
    await rm(file("daemon.pid"));
    await writeReport(reportOf("own", "confirmed"));
    present = false;
    await expect(waiting).resolves.toMatchObject({ kind: "clear" });
  });

  it("gives up when another service starts during the wait", async () => {
    await writeFile(file("daemon-state.json"), stateOf("own", "stopped"));
    const waiting = check({ own: "same", b: "same" }, 12_000);
    await delay(80);
    await writeFile(file("daemon.pid"), lockOf("b"));
    await expect(waiting).resolves.toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining("changed") as string,
    });
  });

  it("does not take a finished wait for a reused PID", async () => {
    const legacy = { startToken: undefined };
    await writeFile(
      file("daemon-state.json"),
      stateOf("own", "stopped", legacy),
    );
    await writeReport(reportOf("own", "confirmed"));
    const started = performance.now();
    await expect(check({}, 300)).resolves.toMatchObject({
      kind: "blocked",
      reason: expect.stringContaining("Cannot verify") as string,
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
