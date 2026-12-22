import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExecClient } from "./client.js";
import { PipeFixture, target } from "./pipe.test-utils.js";
import { remoteProcess } from "./process.js";
import type { ProcessCloseInfo, ProcessHandle } from "../types.js";

let root: string;
let client: ExecClient;
let pipes: PipeFixture;
beforeEach(async () => {
  pipes = await PipeFixture.create();
  root = pipes.root;
  client = await pipes.connect();
});
afterEach(async () => {
  await pipes.close();
});

it("checks the actual target, rejects oversize requests and keeps the channel usable", async () => {
  expect(client.info).toMatchObject(target);
  await expect(client.request("absent", {})).rejects.toMatchObject({
    code: "UNSUPPORTED",
    sent: false,
  });
  await expect(
    client.request("exec", { root, args: ["x".repeat(65536)] }),
  ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", sent: false });
  expect(client.info.capabilities).toContain("exec");
});

function command(
  script: string,
  cwd = root,
): {
  handle: ProcessHandle;
  ready: Promise<void>;
  done: Promise<{
    code: number | null;
    signal: string | null;
    info?: ProcessCloseInfo;
  }>;
  history: string[];
  stdout(): string;
  stderr(): string;
} {
  const executor = remoteProcess(client, { root });
  if (!executor.shellPath) throw new Error("Missing target shell");
  const handle = executor.spawn({
    file: executor.shellPath,
    args: ["-c", script],
    cwd,
    env: { REMOVED_BY_EXEC: undefined, SET_BY_EXEC: "ok" },
  });
  let notify!: () => void;
  const ready = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const history: string[] = [];
  const done = new Promise<{
    code: number | null;
    signal: string | null;
    info?: ProcessCloseInfo;
  }>((resolve, reject) => {
    handle.observe({
      stdout(bytes) {
        out.push(Buffer.from(bytes));
        notify();
      },
      stderr(bytes) {
        err.push(Buffer.from(bytes));
      },
      error: reject,
      exit() {
        history.push("exit");
      },
      close(code, signal, info) {
        history.push("close");
        resolve({ code, signal, info });
      },
    });
  });
  return {
    handle,
    done,
    ready,
    history,
    stdout: (): string => Buffer.concat(out).toString(),
    stderr: (): string => Buffer.concat(err).toString(),
  };
}

const unix = it.skipIf(process.platform === "win32");
unix(
  "cancels one running command while preserving the other request and its environment",
  async () => {
    const a = command("printf ready; exec sleep 20");
    const b = command(
      'sleep 0.2; printf "%s/%s" "$SET_BY_EXEC" "$REMOVED_BY_EXEC"; printf tail >&2; exit 7',
    );
    await a.ready;
    expect((await a.handle.stop()).status).toBe("confirmed");
    await expect(a.done).resolves.toMatchObject({
      info: { cleanup: "confirmed" },
    });
    await expect(b.done).resolves.toMatchObject({
      code: 7,
      info: { cleanup: "confirmed", outputComplete: true },
    });
    expect(b.stdout()).toBe("ok/");
    expect(b.stderr()).toBe("tail");
    expect(b.history).toEqual(["exit", "close"]);
  },
);
unix(
  "does not finish the process when both output streams close first",
  async () => {
    const a = command("exec 1>&- 2>&-; sleep 0.1; exit 23");
    expect((await a.done).code).toBe(23);
    expect(a.history).toEqual(["exit", "close"]);
  },
);
unix(
  "cleans a descendant with redirected output after its parent exits",
  async () => {
    const a = command("sleep 20 </dev/null >/dev/null 2>&1 & echo $!; exit 0");
    await expect(a.done).resolves.toMatchObject({
      code: 0,
      info: { cleanup: "confirmed", terminatedChildren: true },
    });
    expect(() => process.kill(Number(a.stdout().trim()), 0)).toThrow();
  },
);
unix(
  "rejects commands outside the granted directory without disturbing the next request",
  async () => {
    await expect(command("exit 0", tmpdir()).done).rejects.toMatchObject({
      code: "EACCES",
    });
    const a = command("printf '%50000s' z; printf err >&2");
    expect((await a.done).info?.outputComplete).toBe(true);
    expect(a.stdout()).toHaveLength(50000);
    expect(a.stderr()).toBe("err");
  },
);

unix(
  "keeps draining stdout while the command handles cancellation",
  async () => {
    const a = command(
      // Announce readiness from the background job after the shell installed its trap.
      "trap 'echo first; sleep 0.03; echo last; touch cleaned; exit 0' TERM; (echo ready; exec sleep 12) & wait",
    );
    await a.ready;
    await a.handle.stop();
    expect((await a.done).code).toBe(0);
    expect(a.stdout()).toContain("last");
    expect((await command("test -f cleaned").done).code).toBe(0);
  },
);
