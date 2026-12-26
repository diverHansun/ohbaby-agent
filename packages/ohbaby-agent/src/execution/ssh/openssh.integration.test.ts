import { afterEach, expect, it, vi } from "vitest";
import * as tree from "../../shell/process.js";
import { openVerified, sshRoute, testLogin } from "./openssh.js";

// Exercise real pipes, process exit and the exact KnownHostsCommand helper without a server.
const fixture = vi.hoisted(() => ({
  calls: [] as string[][],
  closed: [] as Promise<void>[],
  script: String.raw`
const args = process.argv.slice(1);
const host = args[args.indexOf("--") + 1];
if (args.includes("-G")) {
  console.log("hostname server\nuser alice\nport 22");
  if (host === "custom") console.log("knownhostscommand existing");
  process.exit(0);
}
const option = args.find(item => item.startsWith("KnownHostsCommand="));
const [,node,file] = /^KnownHostsCommand="([^"]+)" "([^"]+)" %I %f %t %K %H %h %p %r$/.exec(option);
function observe(reason, key) {
  const result = require("node:child_process").spawnSync(node,[file,reason,key,"ssh-ed25519","AAAA","server","server","22","alice"]);
  if (result.status !== 0 || result.stdout.length) process.exit(89);
}
if(host==="dns-down"){console.error("ssh: Could not resolve hostname server: Temporary failure in name resolution");process.exit(255);}
if (host === "denied") {
  console.error("secret authentication details");
  process.exit(255);
}
observe("ORDER","NONE");
observe("ADDRESS","SHA256:"+"Z".repeat(43));
const windows = args.at(-1).startsWith("powershell.exe ");
if (host !== "missing") observe("HOSTNAME","SHA256:"+(host === "changed" && windows ? "B" : "A").repeat(43));
if (host === "auth-after-key") process.exit(255);
if (host === "untrusted") { console.error("Host key verification failed."); process.exit(255); }
if (host === "ambiguous") observe("HOSTNAME","SHA256:"+"B".repeat(43));
if (host === "noisy") console.log("unexpected banner");
if (host === "huge") console.log("x".repeat(6000));
if (["windows","changed"].includes(host) && !windows) process.exit(1);
if (host === "late-status") {
  console.log("ohbaby-ssh alice");
  process.stdin.once("data",()=>{process.stdout.end();setTimeout(()=>process.exit(43),60)});
} else if (host === "binary") {
  process.stdout.write("ohbaby-ssh ");
  setImmediate(()=>console.log("alice"));
  process.stdin.once("data",buf=>{
    if (buf[0] !== 49) process.exit(9);
    process.stdout.write(Buffer.from([0,255,1]));
    process.stdout.write(buf.subarray(1));
    process.stdin.pipe(process.stdout);
  });
} else if (host === "remote-timeout") {
  console.log("ohbaby-ssh alice");
  process.stdin.once("data",()=>process.exit(31));
} else if (host === "slow") {
  setInterval(()=>{}, 1000);
} else {
  process.stderr.write("x".repeat(100000));
  process.stdout.write("ohbaby-ssh ");
  setImmediate(()=>console.log("alice"));
  process.stdin.once("data",buf=>{
    if (buf[0] !== 49) process.exit(9);
    if (host === "late-noise") console.log("noise");
    if (host !== "no-ack") console.log("ok");
    process.exit(0);
  });
}
`,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    spawn(
      command: string,
      args: string[],
      options: object,
    ): ReturnType<typeof original.spawn> {
      if (command !== "ssh") throw new Error("unexpected child");
      fixture.calls.push(args);
      const script = args.includes("held")
        ? "setInterval(()=>{}, 1000)"
        : fixture.script;
      const child = original.spawn(
        process.execPath,
        ["-e", script, "--", ...args],
        options,
      );
      fixture.closed.push(
        new Promise<void>((resolve) => {
          child.once("close", () => {
            resolve();
          });
        }),
      );
      return child;
    },
  };
});

const identity = { account: "alice", fingerprint: "SHA256:" + "A".repeat(43) };
// Cancellation can settle before Windows delivers close. Only close returns
// a physical login slot, including for children from the preceding test.
async function waitForChildren(): Promise<void> {
  await Promise.all(fixture.closed.splice(0));
}
afterEach(async () => {
  vi.useRealTimers();
  await waitForChildren();
  fixture.calls.length = 0;
});

it("uses strict host trust, observes only HOSTNAME and drains diagnostic output", async () => {
  await expect(
    testLogin({ host: "lab", expectedIdentity: identity }),
  ).resolves.toEqual(identity);
  expect(fixture.calls).toHaveLength(2);
  expect(fixture.calls[0]).toContain("-G");
  expect(fixture.calls[1]).toEqual(
    expect.arrayContaining([
      "-T",
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "ControlPath=none",
      "ForwardAgent=no",
      "UpdateHostKeys=no",
      "ClearAllForwardings=yes",
      "PermitLocalCommand=no",
    ]),
  );
});
it("requests a dedicated PTY without changing pipe trust or forwarding", () => {
  const args = ["--", "lab"];
  const pipe = sshRoute("pipe", args, "run");
  const terminal = sshRoute("terminal", args, "run");
  expect(pipe[0]).toBe("-T");
  expect(pipe).not.toContain("ServerAliveInterval=15");
  expect(terminal).toEqual([
    "-tt",
    "-e",
    "none",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    ...pipe.slice(1),
  ]);
});
it("can retry a network DNS failure without treating permission failures as offline", async () => {
  await expect(testLogin({ host: "dns-down" })).rejects.toMatchObject({
    code: "NETWORK",
  });
});
it("preserves a user's known-hosts command without connecting", async () => {
  await expect(testLogin({ host: "custom" })).rejects.toMatchObject({
    stage: "identity",
    code: "UNVERIFIED",
  });
  expect(fixture.calls).toHaveLength(1);
});
it.each(["missing", "ambiguous", "noisy", "huge", "late-noise", "no-ack"])(
  "fails closed for %s",
  async (host) => {
    await expect(testLogin({ host })).rejects.toMatchObject({
      stage: "identity",
      code: "UNVERIFIED",
    });
  },
);
it.each([
  { ...identity, account: "bob" },
  { ...identity, fingerprint: "SHA256:" + "B".repeat(43) },
])("rejects a changed binding", async (expectedIdentity) => {
  await expect(
    testLogin({ host: "lab", expectedIdentity }),
  ).rejects.toMatchObject({ stage: "identity", code: "MISMATCH" });
});
it("does not retry authentication failures or leak raw errors", async () => {
  const failure = testLogin({ host: "denied" });
  await expect(failure).rejects.not.toThrow("secret");
  await expect(failure).rejects.toMatchObject({
    stage: "login",
    code: "FAILED",
  });
  expect(fixture.calls).toHaveLength(2);
});
it("keeps a known key mismatch even if authentication failed afterwards", async () => {
  const expectedIdentity = {
    ...identity,
    fingerprint: "SHA256:" + "X".repeat(43),
  };
  await expect(
    testLogin({ host: "auth-after-key", expectedIdentity }),
  ).rejects.toMatchObject({ stage: "identity", code: "MISMATCH" });
  expect(fixture.calls).toHaveLength(2);
});

it("keeps an explicit trust failure distinct from an unknown 255", async () => {
  await expect(testLogin({ host: "untrusted" })).rejects.toMatchObject({
    stage: "identity",
    code: "UNVERIFIED",
  });
});

it("checks Windows on its own connection with a fresh observer", async () => {
  await expect(testLogin({ host: "windows" })).resolves.toEqual(identity);
  const observers = fixture.calls
    .flat()
    .filter((a) => a.startsWith("KnownHostsCommand="));
  expect(new Set(observers).size).toBe(2);
});
it("does not approve a different host on the second connection", async () => {
  await expect(testLogin({ host: "changed" })).rejects.toMatchObject({
    stage: "identity",
    code: "MISMATCH",
  });
});

it("identifies a remote wait timeout", async () => {
  await expect(testLogin({ host: "remote-timeout" })).rejects.toMatchObject({
    stage: "identity",
    code: "TIMEOUT",
  });
});

it("shares a single 60-second deadline across login steps", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const pending = testLogin({ host: "slow" });
  vi.advanceTimersByTime(55_000);
  await vi.waitFor(
    () => {
      expect(fixture.calls).toHaveLength(2);
    },
    { timeout: 3000 },
  );
  const expired = expect(pending).rejects.toMatchObject({ code: "TIMEOUT" });
  vi.advanceTimersByTime(5_000);
  vi.useRealTimers();
  await expired;
});

it("limits simultaneous logins and returns slots after cancellation", async () => {
  const cancel = new AbortController();
  const active = Array.from({ length: 16 }, () =>
    testLogin({ host: "slow" }, cancel.signal),
  );
  const completed = Promise.allSettled(active);
  try {
    await expect(testLogin({ host: "extra" })).rejects.toMatchObject({
      stage: "admission",
      code: "BUSY",
    });
    expect(fixture.calls).toHaveLength(16);
  } finally {
    cancel.abort();
    await completed;
  }
  await waitForChildren();
  await expect(testLogin({ host: "lab" })).resolves.toEqual(identity);
});

it("reserves the slot until the original SSH process actually exits", async () => {
  const controller = new AbortController();
  const kill = vi.spyOn(tree, "killTree").mockResolvedValueOnce({
    status: "unconfirmed",
    reason: "observation-expired",
  });
  const others = new AbortController();
  let running: Promise<unknown> | undefined;
  try {
    // Interrupt the first configuration query before the OS reports an exit.
    const first = testLogin({ host: "held" }, controller.signal);
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: "CANCELLED" });
    const pending = Array.from({ length: 15 }, () =>
      testLogin({ host: "slow" }, others.signal),
    );
    running = Promise.allSettled(pending);
    await expect(testLogin({ host: "extra" })).rejects.toMatchObject({
      code: "BUSY",
    });
  } finally {
    const held = kill.mock.calls.at(0)?.[0];
    kill.mockRestore();
    if (held) await tree.killTree(held);
    others.abort();
    await running;
  }
});

it("cancels before spawning", async () => {
  await expect(
    testLogin({ host: "lab" }, AbortSignal.abort()),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  expect(fixture.calls).toHaveLength(0);
});
it("aborts a hung login and waits for shutdown", async () => {
  const cancel = new AbortController();
  const pending = testLogin({ host: "slow" }, cancel.signal);
  await vi.waitFor(() => {
    expect(fixture.calls).toHaveLength(2);
  });
  cancel.abort();
  await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
});

it("hands off exact binary bytes even with immediate output and early exit", async () => {
  const grant = vi.fn();
  const channel = await openVerified(
    { host: "binary", expectedIdentity: identity },
    false,
    "exit 0",
    new AbortController().signal,
    grant,
  );
  expect(grant).toHaveBeenCalledWith(identity);
  channel.writable.end(Buffer.from([0, 128, 10]));
  const data: Buffer[] = [];
  for await (const part of channel.readable) data.push(part as Buffer);
  expect(await channel.exited).toBe(0);
  expect(Buffer.concat(data)).toEqual(Buffer.from([0, 255, 1, 0, 128, 10]));
  await channel.closed;
});

it("never grants a different account and stops at the last authorization check", async () => {
  const grant = vi.fn(() => {
    throw new Error("revoked");
  });
  const open = (account: string): ReturnType<typeof openVerified> =>
    openVerified(
      { host: "binary", expectedIdentity: { ...identity, account } },
      false,
      "exit 0",
      new AbortController().signal,
      grant,
    );
  await expect(open("bob")).rejects.toMatchObject({
    stage: "identity",
    code: "MISMATCH",
  });
  expect(grant).not.toHaveBeenCalled();
  await expect(open("alice")).rejects.toThrow("revoked");
  expect(grant).toHaveBeenCalledOnce();
});

it("preserves the SSH refusal status that follows EOF", async () => {
  const ch = await openVerified(
    { host: "late-status", expectedIdentity: identity },
    false,
    "exit 43",
    new AbortController().signal,
    () => undefined,
  );
  ch.readable.resume();
  await new Promise<void>((resolve) => ch.readable.once("end", resolve));
  await ch.close();
  expect(await ch.exited).toBe(43);
});
