import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  binary,
  linuxWorker,
  PipeFixture,
  target,
} from "../../../packages/ohbaby-agent/src/execution/remote/pipe.test-utils.js";

// Samples are observations, not limits. Linux sums the two executor processes,
// including shared pages in each RSS, without charging the command's RSS to them.
function sample(pid: number): { rssKiB: number; handles: number } {
  const shell = (program: string, ...args: string[]): string =>
    execFileSync(program, args, {
      encoding: "utf8",
      timeout: program === "powershell.exe" ? 30_000 : 10_000,
    }).trim();
  if (process.platform === "linux") {
    const base = "/proc/" + String(pid);
    const status = readFileSync(base + "/status", "utf8");
    return {
      rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]),
      handles: readdirSync(base + "/fd").length,
    };
  }
  if (process.platform === "darwin") {
    return {
      rssKiB: Number(shell("ps", "-p", String(pid), "-o", "rss=")),
      handles: shell("lsof", "-nP", "-Ff", "-p", String(pid))
        .split("\n")
        .filter((s) => /^f\d/.test(s)).length,
    };
  }
  const [rss, handles] = shell(
    "powershell.exe",
    "-NoProfile",
    "-Command",
    "$p=Get-Process -Id " + String(pid) + "; $p.WorkingSet64; $p.HandleCount",
  )
    .split(/\s+/)
    .map(Number);
  return { rssKiB: Math.ceil(rss / 1024), handles };
}

it("reports native executor RSS, open handles and repeated channel cleanup", async () => {
  if (!process.env.OHBABY_EXEC_PACKAGE_ROOT)
    throw new Error("Expected unpacked Exec");
  const pipes = await PipeFixture.create();
  // PowerShell may create AppData in the fixture profile. Check the workspace separately.
  const root = join(pipes.root, "work");
  mkdirSync(root);
  const file = join(root, "transfer.txt");
  const data = "sample text line\n".repeat(131072);
  writeFileSync(file, data);
  const started = performance.now();
  try {
    const { client, pid, closed } = await pipes.open();
    const helloMs = Math.round(performance.now() - started);
    const ids = [pid];
    if (client.info.cleanupMode === "linuxSupervisor")
      ids.push(linuxWorker(pid));
    const phases: Record<string, ReturnType<typeof sample>> = {};
    const measure = (name: string): void => {
      if (Object.hasOwn(phases, name)) return;
      phases[name] = ids.map(sample).reduce((a, b) => ({
        rssKiB: a.rssKiB + b.rssKiB,
        handles: a.handles + b.handles,
      }));
      expect(phases[name].rssKiB).toBeGreaterThan(0);
      expect(phases[name].handles).toBeGreaterThan(0);
    };
    measure("startup");
    await delay(200);
    measure("idle");
    await client.request(
      "fs.read",
      { root, path: file, mode: "bytes", offset: 0, limit: data.length },
      {
        onEvent: () => {
          measure("transfer");
        },
      },
    );
    await Promise.all(
      Array.from({ length: 4 }, () =>
        client.request(
          "search.grep",
          { root, target: file, fileOnly: true, pattern: "sample" },
          {
            onEvent: () => {
              measure("search");
            },
          },
        ),
      ),
    );
    expect(phases.search).toBeDefined();
    expect(phases.transfer).toBeDefined();
    const windows = process.platform === "win32";
    const controller = new AbortController();
    let childStats: ReturnType<typeof sample> | undefined;
    let text = "";
    const result = await client.request(
      "exec",
      {
        root,
        cwd: root,
        file: client.info.shellPath,
        args: windows
          ? ["-NoProfile", "-Command", "$PID; Start-Sleep 20"]
          : ["-c", "echo $$; exec sleep 20"],
      },
      {
        signal: controller.signal,
        onEvent(kind, chunk) {
          if (kind !== "stdout" || childStats) return;
          text += Buffer.from(String(chunk.base64), "base64").toString();
          if (!text.includes("\n")) return;
          childStats = sample(Number(text.trim()));
          controller.abort();
        },
      },
    );
    expect(childStats).toBeDefined();
    expect(result.cleanup).toBe("confirmed");
    measure("final");
    const cleanupMode = client.info.cleanupMode;
    await client.close();
    await closed;
    for (let n = 0; n < 5; n++) {
      const next = await pipes.open();
      await next.client.close();
      await next.closed;
      expect(next.child.exitCode).toBe(0);
    }
    expect(readdirSync(root)).toEqual(["transfer.txt"]);
    process.stdout.write(
      "Exec resources " +
        JSON.stringify({
          ...target,
          os: release(),
          cpu: cpus()[0].model,
          cleanupMode,
          sha256: createHash("sha256")
            .update(readFileSync(binary))
            .digest("hex"),
          helloMs,
          transferredBytes: data.length,
          concurrentSearches: 4,
          phases,
          sampledPeakKiB: Math.max(
            ...Object.values(phases).map((p) => p.rssKiB),
          ),
          command: childStats,
          reopenCount: 5,
          leftoverFiles: 0,
        }) +
        "\n",
    );
  } finally {
    await pipes.close();
  }
});
