import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExecClient } from "../../../packages/ohbaby-agent/src/execution/remote/client.js";
import { remoteFiles } from "../../../packages/ohbaby-agent/src/execution/remote/files.js";
import {
  binary,
  linuxWorker,
  PipeFixture,
} from "../../../packages/ohbaby-agent/src/execution/remote/pipe.test-utils.js";

if (!process.env.OHBABY_EXEC_PACKAGE_ROOT)
  throw new Error("Expected unpacked Exec");
let pipes: PipeFixture;
let root: string;
beforeEach(async () => {
  pipes = await PipeFixture.create();
  root = join(pipes.root, "project with spaces");
  mkdirSync(root);
});
afterEach(() => pipes.close());

function command(
  client: ExecClient,
  file: string,
  args: string[],
): {
  done: ReturnType<ExecClient["request"]>;
  controller: AbortController;
  pid(): Promise<number>;
  stdout(): string;
} {
  const controller = new AbortController();
  let stdout = "";
  const done = client.request(
    "exec",
    { root, cwd: root, file, args },
    {
      signal: controller.signal,
      onEvent(kind, data) {
        if (kind === "stdout")
          stdout += Buffer.from(String(data.base64), "base64").toString();
      },
    },
  );
  const pid = async (): Promise<number> => {
    await expect.poll(() => stdout, { timeout: 10_000 }).toMatch(/^\d+\r?\n/);
    return Number(stdout.trim());
  };
  return { done, controller, pid, stdout: (): string => stdout.trim() };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it.skipIf(process.platform === "win32").each(["disconnect", "kill"])(
  "checks descendant cleanup on %s",
  async (action) => {
    const { client, pid: parent, closed } = await pipes.open();
    const supervisor = client.info.cleanupMode === "linuxSupervisor";
    const worker = supervisor ? linuxWorker(parent) : parent;
    const job = command(client, "/bin/sh", [
      "-c",
      "sleep 30 </dev/null >/dev/null 2>&1 & echo $!; wait",
    ]);
    const result = job.done.catch(() => undefined);
    const pid = await job.pid();
    try {
      expect(alive(pid)).toBe(true);
      if (action === "disconnect") await client.close();
      else process.kill(worker, "SIGKILL");
      await closed;
      await result;
      if (action === "disconnect" || supervisor)
        await expect.poll(() => alive(pid)).toBe(false);
      else
        process.stdout.write(
          "Process-group hard kill, descendant still alive: " +
            String(alive(pid)) +
            "\n",
        );
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
      await expect.poll(() => alive(pid)).toBe(false);
    }
  },
);

it.runIf(process.platform === "linux")(
  "reports processGroup when the kernel refuses child-subreaper setup",
  async () => {
    const launcher = join(root, "fallback");
    execFileSync("cc", [
      join(import.meta.dirname, "no-subreaper.c"),
      "-o",
      launcher,
    ]);
    const { client } = await pipes.open(launcher, [binary]);
    expect(client.info.cleanupMode).toBe("processGroup");
    const job = command(client, "/bin/sh", ["-c", "echo $$; exec sleep 20"]);
    const pid = await job.pid();
    job.controller.abort();
    await expect(job.done).resolves.toMatchObject({ cleanup: "confirmed" });
    expect(alive(pid)).toBe(false);
  },
);

const windows = it.runIf(process.platform === "win32");
function powershell(
  client: ExecClient,
  script: string,
): ReturnType<typeof command> {
  const shell = client.info.shellPath;
  if (!shell) throw new Error("Missing shell");
  expect(shell).toMatch(/(pwsh|powershell)\.exe$/i);
  return command(client, shell, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);
}

windows(
  "quotes PowerShell and cmd arguments in a directory with spaces",
  async () => {
    const client = await pipes.connect();
    const ps = powershell(
      client,
      "Write-Output 'a & b'; (Get-Location).Path; exit 7",
    );
    expect(await ps.done).toMatchObject({ exitCode: 7, cleanup: "confirmed" });
    expect(ps.stdout().replaceAll("\r", "")).toBe("a & b\n" + root);
    const cmd = command(client, process.env.ComSpec ?? "cmd.exe", [
      "/d",
      "/s",
      "/c",
      "echo a ^& b && cd",
    ]);
    expect(await cmd.done).toMatchObject({ exitCode: 0, cleanup: "confirmed" });
    expect(
      cmd
        .stdout()
        .split(/\r?\n/)
        .map((s) => s.trim()),
    ).toEqual(["a & b", root]);
  },
);

windows(
  "cancels a Windows Job and cleans descendants if the leader exits first",
  async () => {
    const client = await pipes.connect();
    for (const cancel of [true, false]) {
      const job = powershell(
        client,
        "$child = Start-Process ping.exe -ArgumentList '-n 30 127.0.0.1' -PassThru -WindowStyle Hidden; $child.Id; " +
          (cancel ? "Start-Sleep 30" : "exit 0"),
      );
      const pid = await job.pid();
      if (cancel) job.controller.abort();
      expect(await job.done).toMatchObject({
        cleanup: "confirmed",
        terminatedChildren: true,
      });
      await expect.poll(() => alive(pid)).toBe(false);
    }
  },
);

windows(
  "leaves the original content intact when Windows denies replacement",
  async () => {
    const client = await pipes.connect();
    const files = remoteFiles(client, { root, fsId: "ssh:release" });
    const filePath = join(root, "original.txt");
    writeFileSync(filePath, "unchanged");
    const version = (await files.stat(filePath)).version;
    const key = createHash("sha256")
      .update(await files.resourcePath(filePath))
      .digest("hex");
    const lock = join(
      userInfo().homedir,
      ".ohbaby",
      "execute",
      "commit-locks",
      key + ".lock",
    );
    const locked = powershell(
      client,
      "$f = [IO.File]::Open((Join-Path $PWD 'original.txt'), 'Open', 'Read', 'Read'); $PID; Start-Sleep 30",
    );
    try {
      await locked.pid();
      await expect(
        files.writeAtomic({ filePath, previous: version, content: "replaced" }),
      ).rejects.toThrow();
      expect(readFileSync(filePath, "utf8")).toBe("unchanged");
    } finally {
      locked.controller.abort();
      await locked.done;
      rmSync(lock, { force: true });
    }
  },
);
