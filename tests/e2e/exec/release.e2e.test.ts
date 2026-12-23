import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  binary,
  linuxWorker,
  PipeFixture,
  target,
} from "../../../packages/ohbaby-agent/src/execution/remote/pipe.test-utils.js";
import { encodeFrame } from "../../../packages/ohbaby-agent/src/execution/remote/protocol.js";
import { verify } from "../../../packages/ohbaby-exec/scripts/release.mjs";

const { OHBABY_EXEC_PACKAGE_ROOT: root, OHBABY_EXEC_SCOPE: scope } =
  process.env;
if (!root || !scope)
  throw new Error(
    "Release tests require an unpacked package and explicit scope",
  );
const meta = verify(root, scope);
const sha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
const hello = (protocol: number): Buffer =>
  encodeFrame({ type: "request", id: 1, op: "hello", params: { protocol } });
let pipes: PipeFixture;
let install: string;

beforeEach(async () => {
  pipes = await PipeFixture.create();
  install = join(pipes.root, "exec with spaces");
});

afterEach(async () => {
  await pipes.close();
});

it("requires the packaged version, full capabilities and native cleanup mode", async () => {
  const client = await pipes.connect();
  const mode = {
    linux: "linuxSupervisor",
    darwin: "processGroup",
    win32: "windowsJob",
  }[target.platform];
  expect(client.info).toMatchObject({
    ...target,
    executorVersion: meta.version,
    protocol: 1,
    cleanupMode: mode,
  });
  expect(client.info.capabilities).toEqual(
    expect.arrayContaining([
      "exec",
      "fs.stat",
      "fs.path",
      "fs.mkdir",
      "fs.readdir",
      "fs.read",
      "fs.writeAtomic",
      "search.glob",
      "search.grep",
    ]),
  );
  const reply = execFileSync(binary, { input: hello(2), timeout: 10_000 });
  expect(reply.readUInt32BE(0)).toBe(reply.length - 4);
  expect(JSON.parse(reply.subarray(4).toString())).toMatchObject({
    type: "error",
    code: "PROTOCOL_MISMATCH",
    protocol: 1,
  });
});

it.runIf(process.platform === "win32")(
  "starts with only the Windows system shell on PATH",
  () => {
    const windows = process.env.SystemRoot ?? "C:\\Windows";
    const reply = execFileSync(binary, {
      env: { ...process.env, PATH: join(windows, "System32") },
      input: hello(1),
      timeout: 10_000,
    });
    expect(
      JSON.parse(reply.subarray(4, 4 + reply.readUInt32BE(0)).toString()),
    ).toMatchObject({
      type: "result",
      value: {
        ...target,
        shellPath: join(windows, "System32", "cmd.exe"),
        cleanupMode: "windowsJob",
      },
    });
  },
);

interface Copy {
  id: string;
  path: string;
  version: string;
  platform: string;
  arch: string;
  sha256: string;
}
function stage(file = binary): Copy {
  const id = randomBytes(16).toString("hex");
  const path = "copies/" + id + "/" + basename(binary);
  mkdirSync(dirname(join(install, path)), { recursive: true });
  mkdirSync(join(install, "locks"), { recursive: true });
  copyFileSync(file, join(install, path));
  writeFileSync(lock(id), "", { flag: "wx" });
  return {
    id,
    platform: target.platform,
    arch: target.arch,
    version: meta.version,
    path,
    sha256,
  };
}

function lock(id: string): string {
  return join(install, "locks", id + ".lock");
}
function record(): unknown {
  return JSON.parse(
    readFileSync(join(install, "install.json"), "utf8"),
  ) as unknown;
}
function managed(copy: Copy): ReturnType<PipeFixture["open"]> {
  return pipes.open(join(install, copy.path), ["--managed", install, copy.id]);
}
function maintain(copy: Copy, request: object): unknown {
  const out = execFileSync(
    join(install, copy.path),
    ["--maintain", install, copy.id],
    {
      input: JSON.stringify(request),
      timeout: 5_000,
      stdio: "pipe",
    },
  );
  return JSON.parse(out.toString()) as unknown;
}
function publish(
  candidate: Copy,
  current: Copy | null,
  previous: Copy | null,
): void {
  const keep = current?.id ?? null;
  expect(
    maintain(candidate, {
      op: "publish",
      current: keep,
      previous: previous?.id ?? null,
      candidate,
      keep,
    }),
  ).toEqual({ status: "ok" });
}
function collect(by: Copy, victim: Copy): unknown {
  return maintain(by, { op: "collect", id: victim.id });
}

it("refuses managed startup without the pre-created lock", () => {
  const copy = stage();
  rmSync(lock(copy.id));
  const out = spawnSync(
    join(install, copy.path),
    ["--managed", install, copy.id],
    // Missing locks fail before stdin is read. Sending a frame here races EPIPE.
    { stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 },
  );
  expect(out.error).toBeUndefined();
  expect(out.status).toBeGreaterThan(0);
  expect(out.stdout.length).toBe(0);
  expect(out.stderr.toString()).toContain("Invalid executor installation");
  expect(existsSync(lock(copy.id))).toBe(false);
});

it("keeps a retired image pinned through two upgrades, then collects only that image", async () => {
  const a = stage(),
    b = stage(),
    c = stage();
  const trial = await managed(a);
  await trial.client.close();
  await trial.closed;
  publish(a, null, null);
  const running = await managed(a);
  publish(b, a, null);
  publish(c, b, a);
  const active = { format: 1, current: c, previous: b };
  expect(record()).toEqual({ ...active, pendingCleanup: [a.id] });
  expect(collect(c, a)).toEqual({ status: "busy" });
  expect(existsSync(join(install, a.path))).toBe(true);
  expect(running.child.exitCode).toBeNull();
  await running.client.close();
  await running.closed;
  expect(collect(c, a)).toEqual({ status: "ok" });
  expect(record()).toEqual({ ...active, pendingCleanup: [] });
  expect(existsSync(join(install, a.path))).toBe(false);
  for (const live of [b, c]) {
    expect(existsSync(join(install, live.path))).toBe(true);
    expect(existsSync(lock(live.id))).toBe(true);
  }
});

it("can retry publication after the maintenance process is killed before EOF", async () => {
  const a = stage();
  const child = spawn(join(install, a.path), ["--maintain", install, a.id]);
  const closed = once(child, "close");
  await once(child, "spawn");
  child.stdin.write('{"op":"publish",');
  child.kill("SIGKILL");
  await closed;
  expect(existsSync(join(install, "install.json"))).toBe(false);
  publish(a, null, null);
  expect(record()).toMatchObject({ current: a });
});

it.runIf(process.env.OHBABY_EXEC_LEGACY)(
  "rejects a same-version debug binary without the maintenance entry point",
  async () => {
    const a = stage(process.env.OHBABY_EXEC_LEGACY);
    const trial = await managed(a);
    await trial.client.close();
    await trial.closed;
    expect(() =>
      maintain(a, {
        op: "publish",
        current: null,
        previous: null,
        candidate: a,
        keep: null,
      }),
    ).toThrow();
    expect(existsSync(join(install, "install.json"))).toBe(false);
  },
);

it.runIf(process.env.OHBABY_EXEC_REHEARSE === "1")(
  "rebuilds a temporary version and rejects old bytes and old manifests",
  async () => {
    const source = resolve("packages/ohbaby-exec");
    const temp = join(pipes.root, "alternate");
    for (const path of [
      "daemon/src",
      "daemon/Cargo.toml",
      "daemon/Cargo.lock",
      "scripts/release.mjs",
      "scripts/build.mjs",
      "package.json",
      "LICENSE",
      "README.md",
    ])
      cpSync(join(source, path), join(temp, path), { recursive: true });
    const next = meta.version.split("-")[0] + "-rehearsal.1";
    for (const file of [
      "daemon/Cargo.toml",
      "daemon/Cargo.lock",
      "package.json",
    ]) {
      const path = join(temp, file);
      const current = readFileSync(path, "utf8");
      writeFileSync(
        path,
        file === "package.json"
          ? JSON.stringify({ ...JSON.parse(current), version: next })
          : current.replace(
              /(name = "ohbaby-exec"\s+version = ")[^"]+"/,
              "$1" + next + '"',
            ),
      );
    }
    const run = (...args: string[]): Buffer =>
      execFileSync(process.execPath, ["scripts/release.mjs", ...args], {
        cwd: temp,
        timeout: 150_000,
      });
    run("build");
    run("pack", "native");
    run("unpack", "native", "dist/ohbaby-exec-" + next + ".tgz");
    const alt = join(temp, "dist/package");
    const expected = { ...target, executorVersion: next };
    const program = join(alt, verify(alt, "native", next).targets[0].path);
    const trial = await pipes.open(program, [], expected);
    await trial.client.close();
    await trial.closed;
    await expect(pipes.open(binary, [], expected)).rejects.toMatchObject({
      code: "INVALID_HELLO",
    });
    copyFileSync(binary, program);
    expect(() => verify(alt, "native", next)).toThrow();
    copyFileSync(
      join(root, "bin/manifest.json"),
      join(alt, "bin/manifest.json"),
    );
    expect(() => verify(alt, "native", next)).toThrow();
  },
);

function state(pid: number): string | undefined {
  const status = readFileSync("/proc/" + String(pid) + "/status", "utf8");
  return /^State:\s+(\S)/m.exec(status)?.[1];
}

it.runIf(process.platform === "linux").each(["supervisor", "worker"])(
  "keeps the image pinned when only the Linux %s survives",
  async (survivor) => {
    const a = stage(),
      b = stage(),
      c = stage();
    publish(a, null, null);
    const run = await managed(a);
    expect(run.client.info.cleanupMode).toBe("linuxSupervisor");
    const parent = run.pid;
    const worker = linuxWorker(parent);
    publish(b, a, null);
    publish(c, b, a);
    const hold = survivor === "supervisor" ? parent : worker;
    process.kill(hold, "SIGSTOP");
    try {
      await expect.poll(() => state(hold)).toBe("T");
      if (hold === parent) {
        process.kill(worker, "SIGKILL");
        await expect.poll(() => state(worker)).toBe("Z");
      } else {
        const exit = once(run.child, "exit");
        run.child.kill("SIGKILL");
        await exit;
      }
      expect(collect(c, a)).toEqual({ status: "busy" });
      expect(existsSync(join(install, a.path))).toBe(true);
    } finally {
      process.kill(hold, "SIGCONT");
      await run.client.close();
      await run.closed;
    }
    expect(collect(c, a)).toEqual({ status: "ok" });
  },
);
