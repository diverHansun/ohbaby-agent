import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ExecClient } from "./client.js";

const daemon = join(import.meta.dirname, "../../../../ohbaby-exec/daemon");
const executable =
  process.platform === "win32" ? "ohbaby-exec.exe" : "ohbaby-exec";
const cargoVersion = /^version = "([^"]+)"/m.exec(
  readFileSync(join(daemon, "Cargo.toml"), "utf8"),
)?.[1];
if (!cargoVersion) throw new Error("Missing Cargo version");

function selectBinary(): string {
  const root = process.env.OHBABY_EXEC_PACKAGE_ROOT;
  if (root === undefined && process.env.OHBABY_EXEC_SCOPE === undefined)
    return join(daemon, "target/debug", executable);
  if (!root || !isAbsolute(root))
    throw new Error("Missing unpacked Exec package");
  const manifest = JSON.parse(
    readFileSync(join(root, "bin/manifest.json"), "utf8"),
  ) as {
    version: string;
    targets: { platform: string; arch: string; path: string; sha256: string }[];
  };
  const path =
    "bin/" + process.platform + "-" + process.arch + "/" + executable;
  const matches = manifest.targets.filter(
    (t) => t.platform === process.platform && t.arch === process.arch,
  );
  if (
    manifest.version !== cargoVersion ||
    matches.length !== 1 ||
    matches[0].path !== path
  )
    throw new Error("Incorrect packaged Exec target or version");
  const file = join(root, path);
  if (
    createHash("sha256").update(readFileSync(file)).digest("hex") !==
    matches[0].sha256
  )
    throw new Error("Incorrect packaged Exec digest");
  return file;
}

export function linuxWorker(pid: number): number {
  const file = "/proc/" + String(pid) + "/task/" + String(pid) + "/children";
  const worker = Number(readFileSync(file, "utf8").trim());
  if (!Number.isSafeInteger(worker) || worker < 2)
    throw new Error("Expected a single supervised Linux worker");
  return worker;
}

export const binary = selectBinary();
export const target = {
  executorVersion: cargoVersion,
  platform: process.platform as "darwin" | "linux" | "win32",
  arch: process.arch as "x64" | "arm64",
};

// Give concurrent executors the same disposable directory but separate pipes.
export class PipeFixture {
  private readonly sessions: {
    client: ExecClient;
    closed: Promise<unknown>;
  }[] = [];
  private constructor(readonly root: string) {}

  static async create(): Promise<PipeFixture> {
    return new PipeFixture(
      await realpath(await mkdtemp(join(tmpdir(), "ohbaby-pipe-"))),
    );
  }

  async connect(): Promise<ExecClient> {
    return (await this.open()).client;
  }

  async open(
    file = binary,
    args: string[] = [],
    expected = target,
  ): Promise<{
    child: ChildProcessWithoutNullStreams;
    pid: number;
    client: ExecClient;
    closed: Promise<unknown>;
  }> {
    const child = spawn(file, args, {
      cwd: this.root,
      env: {
        ...process.env,
        REMOVED_BY_EXEC: "present",
        HOME: this.root,
        USERPROFILE: this.root,
      },
    });
    child.stderr.resume();
    const closed = once(child, "close");
    try {
      const client = await ExecClient.connect(
        {
          readable: child.stdout,
          writable: child.stdin,
          exited: once(child, "exit"),
        },
        expected,
      );
      if (!child.pid) throw new Error("Missing executor PID");
      this.sessions.push({ client, closed });
      return { child, pid: child.pid, client, closed };
    } catch (error) {
      child.kill();
      await closed;
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      this.sessions.map(async ({ client, closed }) => {
        await client.close();
        await closed;
      }),
    );
    await rm(this.root, { recursive: true, force: true });
  }
}
