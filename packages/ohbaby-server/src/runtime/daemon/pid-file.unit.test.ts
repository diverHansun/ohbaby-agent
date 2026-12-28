import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonAlreadyRunningError } from "./errors.js";
import { FilePidFile, type FilePidFileOptions } from "./pid-file.js";
import type { MatchProcess } from "./startup-records.js";

vi.mock("node:timers/promises", async (load) => {
  const timers = await load<typeof import("node:timers/promises")>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});

const tempDirs: string[] = [];

async function createPidFilePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ohbaby-daemon-pid-"));
  tempDirs.push(directory);
  return join(directory, "daemon.pid");
}

const START: Pick<FilePidFileOptions, "getPid" | "readStart"> = {
  getPid: () => 1_234,
  readStart: () =>
    Promise.resolve({ state: "present", startToken: "linux:boot:1234" }),
};
const always =
  (match: Awaited<ReturnType<MatchProcess>>): MatchProcess =>
  () =>
    Promise.resolve(match);
const run = (
  pid: number,
  token: string,
): { pid: number; startedAt: number; token: string; startToken: string } => ({
  pid,
  startedAt: 1,
  startToken: `linux:boot:${String(pid)}`,
  token,
});

async function readPidFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((directory) =>
      rm(directory, {
        recursive: true,
        force: true,
      }),
    ),
  );
});

describe("FilePidFile", () => {
  it("creates an exclusive pid file and removes it on release", async () => {
    const path = await createPidFilePath();
    const pidFile = new FilePidFile(path, {
      ...START,
      now: () => 10,
      matchProcess: always("same"),
    });

    const lock = await pidFile.acquire();

    expect(await readPidFile(path)).toMatchObject({
      pid: 1_234,
      startedAt: 10,
      startToken: "linux:boot:1234",
    });
    await expect(pidFile.acquire()).rejects.toBeInstanceOf(
      DaemonAlreadyRunningError,
    );

    await lock.release();

    await expect(readFile(path, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("replaces a stale pid file when the recorded process is gone", async () => {
    const path = await createPidFilePath();
    await writeFile(
      path,
      `${JSON.stringify({ pid: 9_999, startedAt: 1, token: "stale" })}\n`,
      "utf8",
    );
    const checkedPids: number[] = [];
    const pidFile = new FilePidFile(path, {
      now: () => 20,
      getPid: () => 4_321,
      readStart: () => Promise.resolve({ state: "unknown", reason: "denied" }),
      matchProcess: ({ pid }) => {
        checkedPids.push(pid);
        return Promise.resolve("gone");
      },
    });

    const lock = await pidFile.acquire();

    expect(checkedPids).toEqual([9_999, 9_999]);
    // An unreadable marker of our own only drops the optional field.
    expect(await readPidFile(path)).toEqual({
      pid: 4_321,
      startedAt: 20,
      token: lock.record?.token,
    });

    await lock.release();
  });

  it.each(["{", `{"pid":0,"startedAt":1,"token":"invalid"}`])(
    "preserves an invalid lock: %s",
    async (record) => {
      const path = await createPidFilePath();
      await writeFile(path, record);
      const pidFile = new FilePidFile(path, {
        ...START,
        matchProcess: always("gone"),
      });
      await expect(pidFile.acquire()).rejects.toMatchObject({
        startupReason: "record",
        fileName: "daemon.pid",
      });
      expect(await readFile(path, "utf8")).toBe(record);
    },
  );

  it("does not touch a dead lock while a recovery gate is held", async () => {
    const path = await createPidFilePath();
    const record = { pid: 9_999, startedAt: 1, token: "stale" };
    await writeFile(path, JSON.stringify(record));
    await writeFile(`${path}.recovery`, "");
    const pidFile = new FilePidFile(path, {
      ...START,
      matchProcess: always("gone"),
    });
    await expect(pidFile.acquire()).rejects.toMatchObject({
      startupReason: "record",
      fileName: "daemon.pid.recovery",
      message: expect.not.stringMatching(/remove|delete/i) as string,
    });
    expect(await readPidFile(path)).toEqual(record);
  });

  it("recognizes a live owner published by the recovery winner", async () => {
    const path = await createPidFilePath();
    const winner = run(4_321, "winner");
    await writeFile(
      path,
      JSON.stringify({ pid: 9_999, startedAt: 1, token: "stale" }),
    );
    await writeFile(`${path}.recovery`, "");
    vi.mocked(delay).mockImplementationOnce(() =>
      writeFile(path, JSON.stringify(winner)),
    );
    const pidFile = new FilePidFile(path, {
      ...START,
      matchProcess: ({ pid }) =>
        Promise.resolve(pid === winner.pid ? "same" : "gone"),
    });
    await expect(pidFile.acquire()).rejects.toMatchObject({
      name: "DaemonAlreadyRunningError",
      record: winner,
    });
    expect(await readPidFile(path)).toEqual(winner);
    expect(await readFile(`${path}.recovery`, "utf8")).toBe("");
  });

  it("reads a lock that was still being published on the first startup read", async () => {
    const path = await createPidFilePath();
    const record = run(9_999, "live");
    await writeFile(path, "");
    vi.mocked(delay).mockImplementationOnce(() =>
      writeFile(path, JSON.stringify(record)),
    );
    const pidFile = new FilePidFile(path, {
      ...START,
      matchProcess: always("same"),
    });
    await expect(pidFile.acquire()).rejects.toMatchObject({
      name: "DaemonAlreadyRunningError",
      record,
    });
    expect(await readPidFile(path)).toEqual(record);
  });

  it("preserves a lock when its PID cannot be probed", async () => {
    const path = await createPidFilePath();
    const record = { pid: 9_999, startedAt: 1, token: "unverifiable" };
    await writeFile(path, JSON.stringify(record));
    const pidFile = new FilePidFile(path, {
      ...START,
      matchProcess: always("unverified"),
    });
    await expect(pidFile.acquire()).rejects.toMatchObject({
      startupReason: "identity",
      pid: 9_999,
    });
    expect(await readPidFile(path)).toEqual(record);
  });

  it("does not report release success when the PID lock cannot be verified", async () => {
    const path = await createPidFilePath();
    const pidFile = new FilePidFile(path, START);
    const lock = await pidFile.acquire();
    await writeFile(path, "{");
    await expect(lock.release()).rejects.toThrow(path);
    expect(await readFile(path, "utf8")).toBe("{");
  });

  it("reads its own process marker before the lock becomes visible", async () => {
    const path = await createPidFilePath();
    const pidFile = new FilePidFile(path, {
      getPid: () => 1_234,
      readStart: async () => {
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        return { state: "present", startToken: "darwin:1:2" };
      },
    });
    const lock = await pidFile.acquire();
    expect(lock.record?.startToken).toBe("darwin:1:2");
    await lock.release();
  });

  it("does not let a stale lock hide a live service that lost its own", async () => {
    const path = await createPidFilePath();
    const statePath = join(path, "..", "daemon-state.json");
    const stale = JSON.stringify(run(9_999, "stale"));
    const state = JSON.stringify({
      pid: 8_888,
      pidToken: "live",
      startToken: "linux:boot:8888",
      status: "running",
      host: "127.0.0.1",
      port: 4096,
      authToken: "fixture-secret",
      updatedAt: 1,
    });
    await writeFile(path, stale);
    await writeFile(statePath, state);
    for (const match of ["same", "unverified"] as const) {
      const pidFile = new FilePidFile(path, {
        ...START,
        matchProcess: ({ pid }) =>
          Promise.resolve(pid === 8_888 ? match : "gone"),
      });
      await expect(pidFile.acquire()).rejects.toMatchObject({
        startupReason: "identity",
        pid: 8_888,
      });
      expect(await readFile(path, "utf8")).toBe(stale);
      expect(await readFile(statePath, "utf8")).toBe(state);
    }
    const lock = await new FilePidFile(path, {
      ...START,
      matchProcess: always("gone"),
    }).acquire();
    expect(await readPidFile(path)).toMatchObject({ pid: 1_234 });
    await lock.release();
  });

  it("judges the records again when they change inside the recovery gate", async () => {
    const path = await createPidFilePath();
    await writeFile(path, JSON.stringify(run(9_999, "stale")));
    const winner = run(4_321, "winner");
    let checks = 0;
    const pidFile = new FilePidFile(path, {
      ...START,
      matchProcess: async ({ pid }) => {
        if (pid === winner.pid) return "same";
        // Someone replaces the lock during the check made inside the gate.
        if (++checks === 2) await writeFile(path, JSON.stringify(winner));
        return "gone";
      },
    });
    await expect(pidFile.acquire()).rejects.toBeInstanceOf(
      DaemonAlreadyRunningError,
    );
    expect(await readPidFile(path)).toEqual(winner);
    await expect(readFile(`${path}.recovery`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
