import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecClient } from "./client.js";

const binary = join(
  import.meta.dirname,
  "../../../../ohbaby-exec/daemon/target/debug",
  process.platform === "win32" ? "ohbaby-exec.exe" : "ohbaby-exec",
);
export const target = {
  executorVersion: "0.1.0",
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
    const child = spawn(binary, [], {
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
        target,
      );
      this.sessions.push({ client, closed });
      return client;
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
