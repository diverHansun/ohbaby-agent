import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ohbaby-daemon-check-"));
  await mkdir(join(home, "server"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  process.exitCode = undefined;
  await rm(home, { recursive: true, force: true });
});

async function check(directory = home): Promise<[string, unknown]> {
  vi.stubEnv("OHBABY_HOME", directory);
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.resetModules();
  try {
    await import("./daemon-check.js");
    return [
      write.mock.calls.map(([chunk]) => String(chunk)).join(""),
      process.exitCode,
    ];
  } finally {
    write.mockRestore();
  }
}

it("prints one verdict and exits 0 only if the records allow an installation", async () => {
  expect(await check()).toEqual(["clear\n", 0]);
  // This process owns the PID, but the recorded creation marker is not its own.
  const state = {
    pid: process.pid,
    pidToken: "fixture-secret",
    status: "stopped",
    updatedAt: 1,
  };
  const write = (extra: object): Promise<void> =>
    writeFile(
      join(home, "server", "daemon-state.json"),
      JSON.stringify({ ...state, ...extra }),
    );
  await write({ pid: 2_000_000_000 });
  expect(await check()).toEqual(["notice\n", 0]);
  await write({ pid: 2_000_000_000, status: "crashed" });
  expect(await check()).toEqual(["risk\n", 0]);
  await write({});
  expect(await check()).toEqual(["blocked\n", 1]);
  await write({ pidToken: 1 });
  expect(await check()).toEqual(["blocked\n", 1]);
  expect(await readdir(join(home, "server"))).toEqual(["daemon-state.json"]);
});

it.each(["", "relative/home"])(
  "does not guess a configuration directory: %j",
  async (directory) => {
    expect(await check(directory)).toEqual(["blocked\n", 1]);
  },
);
