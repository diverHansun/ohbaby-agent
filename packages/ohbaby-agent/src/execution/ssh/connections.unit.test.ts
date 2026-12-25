import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecClient } from "../remote/client.js";
import { encodeFrame, type Fields } from "../remote/protocol.js";
import {
  type CheckAccess,
  type PreparedConnection,
  SshConnections,
  type SshLease,
} from "./connections.js";
import type { SshIdentity, SshTarget } from "./target.js";

const mocks = vi.hoisted(() => ({ uptime: 1000, testLogin: vi.fn() }));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  uptime: (): number => mocks.uptime,
}));
vi.mock("./openssh.js", () => ({ testLogin: mocks.testLogin }));

const IDLE = 5 * 60_000;
const lab: SshTarget = { host: "lab" };
const pi: SshIdentity = { fingerprint: "SHA256:pi", account: "pi" };
const other: SshIdentity = { fingerprint: "SHA256:other", account: "pi" };
const path = { root: "/app", path: "/app/a" };
const allow = (): void => undefined;
const never = new AbortController().signal;
const busy = { stage: "admission", code: "BUSY" };
const cancelled = { code: "CANCELLED" };

interface Peer extends PreparedConnection {
  readonly frames: Fields[];
  reply(id: number, value: Fields): void;
  ping(): void;
  /** Lose the channel without a goodbye. */
  drop(): void;
  exit(): void;
}

/** A real client over memory pipes. The fake process exits when stdin ends. */
async function openPeer(
  executorVersion: string,
  { identity = pi, checkedVersion = executorVersion, lingers = false } = {},
): Promise<Peer> {
  const readable = new PassThrough();
  const frames: Fields[] = [];
  let exit!: () => void;
  const closed = new Promise<void>((resolve) => {
    exit = resolve;
  });
  const reply = (id: number, value: Fields): void => {
    readable.write(encodeFrame({ type: "result", id, value }));
  };
  const writable = new Writable({
    write(frame: Buffer, _encoding, done): void {
      frames.push(JSON.parse(frame.toString("utf8", 4)) as Fields);
      done();
    },
    final(done): void {
      done();
      readable.end();
      if (!lingers) exit();
    },
  });
  const expected = {
    executorVersion,
    platform: "linux",
    arch: "arm64",
  } as const;
  const opened = ExecClient.connect({ readable, writable }, expected);
  reply(1, {
    ...expected,
    protocol: 1,
    home: "/home/pi",
    caseSensitive: true,
    shellPath: "/bin/bash",
    cleanupMode: "processGroup",
    capabilities: ["exec", "fs.path", "fs.mkdir"],
    heartbeatMs: 5000,
  });
  return {
    client: await opened,
    identity,
    checkedVersion,
    warnings: [],
    closed,
    frames,
    reply,
    ping(): void {
      readable.write(encodeFrame({ type: "ping" }));
    },
    drop(): void {
      readable.end();
      exit();
    },
    exit,
  };
}

let version: string;
let peers: Peer[];
let prepare: ReturnType<
  typeof vi.fn<
    (
      target: SshTarget,
      signal: AbortSignal,
      checkAccess: CheckAccess,
    ) => Promise<PreparedConnection>
  >
>;
let manager: SshConnections;

async function connect(
  options?: Parameters<typeof openPeer>[1],
): Promise<Peer> {
  const peer = await openPeer(version, options);
  peers.push(peer);
  return peer;
}

function acquire(
  target = lab,
  signal = never,
  check: CheckAccess = allow,
): Promise<SshLease> {
  return manager.acquire(target, signal, check);
}

/** Holds a preparation after its login until the test lets it finish. */
function gate(): {
  open: () => void;
  signal: () => AbortSignal;
} {
  let open!: () => void;
  let seen!: AbortSignal;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  prepare.mockImplementationOnce(async (_target, signal, checkAccess) => {
    seen = signal;
    checkAccess(pi);
    await opened;
    return connect();
  });
  return { open, signal: () => seen };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  version = "1.0.0";
  peers = [];
  mocks.testLogin.mockReset();
  prepare = vi.fn(async (_target, _signal, checkAccess) => {
    checkAccess(pi);
    return connect();
  });
  manager = new SshConnections({ prepare, version: (): string => version });
});

afterEach(async () => {
  for (const peer of peers) peer.exit();
  const closed = manager.close();
  await vi.advanceTimersByTimeAsync(3000);
  await closed;
  vi.useRealTimers();
});

describe("shared preparation", () => {
  it("prepares once, and one caller leaving does not affect the other", async () => {
    const login = gate();
    const leaving = new AbortController();
    const a = acquire(lab, leaving.signal);
    const b = acquire();
    leaving.abort();
    await expect(a).rejects.toMatchObject(cancelled);
    expect(login.signal().aborted).toBe(false);
    login.open();
    const lease = await b;
    expect(lease.identity).toEqual(pi);
    expect((await acquire()).client).toBe(lease.client);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("cancels when the last caller leaves and closes a late channel without disturbing its successor", async () => {
    const login = gate();
    const leaving = new AbortController();
    const a = acquire(lab, leaving.signal);
    await setImmediate();
    leaving.abort();
    await expect(a).rejects.toMatchObject(cancelled);
    expect(login.signal().aborted).toBe(true);
    const lease = await acquire();
    login.open();
    await setImmediate();
    const late = peers[1];
    await late.client.closed;
    expect(late.client).not.toBe(lease.client);
    lease.check();
    expect((await acquire()).client).toBe(lease.client);
  });

  it("reports one failure to every caller and allows a fresh attempt", async () => {
    const failure = new Error("offline");
    prepare.mockRejectedValueOnce(failure);
    const results = await Promise.allSettled([acquire(), acquire()]);
    expect(results).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    await acquire();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("keeps different expected identities and entry points apart", async () => {
    prepare.mockImplementation((target) =>
      connect({ identity: target.expectedIdentity }),
    );
    const leases = await Promise.all([
      acquire({ ...lab, expectedIdentity: pi }),
      acquire({ ...lab, expectedIdentity: other }),
      acquire({ ...lab, user: "pi" }),
    ]);
    expect(new Set(leases.map((lease) => lease.client)).size).toBe(3);
    const again = await acquire({ ...lab, expectedIdentity: other });
    expect(again.client).toBe(leases[1].client);
    // Two identities are known for this entry point, so verify instead of guessing.
    await acquire();
    expect(prepare).toHaveBeenCalledTimes(4);
  });

  it("limits callers waiting for one target", async () => {
    const login = gate();
    const leaving = new AbortController();
    const first = acquire(lab, leaving.signal);
    const waiting = Array.from({ length: 63 }, () => acquire());
    await expect(acquire()).rejects.toMatchObject(busy);
    leaving.abort();
    await expect(first).rejects.toMatchObject(cancelled);
    waiting.push(acquire());
    login.open();
    await Promise.all(waiting);
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

describe("access checks", () => {
  const deny = (): void => {
    throw new Error("disconnected by user");
  };

  it("refuses callers one by one, including late joiners and ready channels", async () => {
    const login = gate();
    const denied = acquire(lab, never, deny);
    const allowed = acquire();
    await expect(denied).rejects.toThrow("disconnected by user");
    await expect(acquire(lab, never, deny)).rejects.toThrow("by user");
    login.open();
    const lease = await allowed;
    await expect(acquire(lab, never, deny)).rejects.toThrow("by user");
    lease.check();
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it("stops before deployment when nobody has access", async () => {
    const deployed = vi.fn();
    prepare.mockImplementationOnce((_target, _signal, checkAccess) => {
      checkAccess(pi);
      deployed();
      return connect();
    });
    await expect(acquire(lab, never, deny)).rejects.toThrow("by user");
    expect(deployed).not.toHaveBeenCalled();
  });

  it("closes the channel if access is withdrawn just before delivery", async () => {
    const login = gate();
    let revoked = false;
    const waiting = acquire(lab, never, () => {
      if (revoked) deny();
    });
    await setImmediate();
    revoked = true;
    login.open();
    await expect(waiting).rejects.toThrow("by user");
    await peers[0].client.closed;
  });

  it("applies a later withdrawal to that lease only", async () => {
    let revoked = false;
    const a = await acquire(lab, never, () => {
      if (revoked) deny();
    });
    const b = await acquire();
    revoked = true;
    expect(a.check).toThrow("by user");
    b.check();
    expect(b.revoked.aborted).toBe(false);
  });
});

describe("holding and releasing", () => {
  it("counts idle time from the last release, whatever the heartbeats", async () => {
    const lease = await acquire();
    const background = lease.retain();
    lease.release();
    lease.release();
    const beat = async (ms: number): Promise<void> => {
      for (let t = 0; t < ms; t += 5000) {
        peers[0].ping();
        await vi.advanceTimersByTimeAsync(5000);
      }
    };
    await beat(IDLE + 10_000);
    lease.check();
    background();
    background();
    expect(lease.check).toThrow();
    expect(lease.retain).toThrow();
    await beat(IDLE - 10_000);
    const again = await acquire();
    expect(again.client).toBe(lease.client);
    again.release();
    await beat(IDLE - 5000);
    expect(again.revoked.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(again.revoked.aborted).toBe(true);
    await again.client.closed;
    expect((await acquire()).client).not.toBe(lease.client);
  });

  it("checks a newer bundled version once and lets bound callers finish", async () => {
    const old = await acquire();
    version = "1.10.0";
    // The upgrade failed, but a compatible older executor could still start.
    prepare.mockImplementationOnce(async () => {
      const peer = await openPeer("1.9.0", { checkedVersion: "1.10.0" });
      peers.push(peer);
      return peer;
    });
    const [a, b] = await Promise.all([acquire(), acquire()]);
    expect(a.client).toBe(b.client);
    expect(a.client).not.toBe(old.client);
    old.check();
    expect(old.revoked.aborted).toBe(false);
    old.release();
    await peers[0].client.closed;
    expect((await acquire()).client).toBe(a.client);
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});

describe("pause, loss and recovery", () => {
  it("stops lending after a host sleep but lets sent work finish on the old channel", async () => {
    const lease = await acquire();
    const sent = lease.client.request("fs.path", path);
    await setImmediate();
    mocks.uptime += 17;
    expect(lease.check).toThrow("suspended");
    expect(lease.revoked.aborted).toBe(true);
    // Nothing redials until active work asks. Concurrent requests share one attempt.
    await setImmediate();
    expect(prepare).toHaveBeenCalledTimes(1);
    const [a, b] = await Promise.all([acquire(), acquire()]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(a.client).toBe(b.client);
    peers[0].reply(2, { path: path.path });
    await expect(sent).resolves.toEqual({ path: path.path });
    lease.release();
    await peers[0].client.closed;
    a.check();
  });

  it("closes an unused channel right after a host sleep", async () => {
    (await acquire()).release();
    mocks.uptime += 17;
    const lease = await acquire();
    await peers[0].client.closed;
    expect(lease.client).toBe(peers[1].client);
  });

  it("never replays or transfers work from a lost channel", async () => {
    const lease = await acquire();
    const lost = vi.fn();
    const off = manager.onLost(lost);
    const bound = { ...lab, expectedIdentity: lease.identity };
    expect(manager.peekInfo(bound)).toBe(lease.client.info);
    expect(
      manager.peekInfo({
        ...bound,
        expectedIdentity: { ...lease.identity, account: "other" },
      }),
    ).toBeUndefined();
    const command = lease.client.request("exec", { root: "/app" });
    await setImmediate();
    peers[0].drop();
    await expect(command).rejects.toMatchObject({
      sent: true,
      outcomeUnknown: true,
    });
    expect(lease.revoked.aborted).toBe(true);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(lost).toHaveBeenCalledWith(bound);
    expect(manager.peekInfo(bound)).toBeUndefined();
    off();
    expect(prepare).toHaveBeenCalledTimes(1);
    const next = await acquire();
    expect(lease.check).toThrow();
    lease.release();
    next.check();
    await setImmediate();
    expect(peers[1].frames.map((frame) => frame.op)).toEqual(["hello"]);
  });

  it("does not retry a failed recovery in the background", async () => {
    await acquire();
    peers[0].drop();
    await setImmediate();
    prepare.mockRejectedValueOnce(new Error("offline"));
    await expect(acquire()).rejects.toThrow("offline");
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});

describe("connection slots", () => {
  const hosts = (count: number): Promise<SshLease[]> =>
    Promise.all(
      Array.from({ length: count }, (_, i) =>
        acquire({ host: `h${String(i)}` }),
      ),
    );

  it("never interrupts active work, for a channel or a login test", async () => {
    await hosts(16);
    await expect(acquire()).rejects.toMatchObject(busy);
    await expect(manager.testLogin(lab)).rejects.toMatchObject(busy);
    expect(mocks.testLogin).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(16);
  });

  it("reclaims the longest idle channel, waits for its exit and shares the wait", async () => {
    prepare.mockImplementation(() => connect({ lingers: true }));
    const leases = await hosts(16);
    leases[3].release();
    await vi.advanceTimersByTimeAsync(10);
    leases[1].release();
    const waiting = Promise.all([acquire(), acquire()]);
    await setImmediate();
    expect(leases[3].revoked.aborted).toBe(true);
    expect(leases[1].revoked.aborted).toBe(false);
    expect(prepare).toHaveBeenCalledTimes(16);
    peers[3].exit();
    const [a, b] = await waiting;
    expect(a.client).toBe(b.client);
    expect(prepare).toHaveBeenCalledTimes(17);
  });

  it("gives up once if the process does not exit, and keeps counting it", async () => {
    prepare.mockImplementation(() => connect({ lingers: true }));
    const leases = await hosts(16);
    leases[0].release();
    const waiting = expect(acquire()).rejects.toMatchObject(busy);
    await vi.advanceTimersByTimeAsync(3000);
    await waiting;
    await expect(acquire()).rejects.toMatchObject(busy);
    expect(prepare).toHaveBeenCalledTimes(16);
    peers[0].exit();
    await setImmediate();
    await acquire();
    await expect(acquire({ host: "more" })).rejects.toMatchObject(busy);
  });

  it("returns a login test's slot after success and failure", async () => {
    mocks.testLogin.mockResolvedValue(pi);
    await expect(manager.testLogin(lab)).resolves.toEqual(pi);
    mocks.testLogin.mockRejectedValue(new Error("denied"));
    await expect(manager.testLogin(lab)).rejects.toThrow("denied");
    await hosts(16);
    expect(prepare).toHaveBeenCalledTimes(16);
  });
});

describe("host shutdown", () => {
  it("cancels logins and preparation, settles sent work and refuses new callers", async () => {
    const lease = await acquire();
    const sent = lease.client.request("fs.mkdir", path);
    await setImmediate();
    prepare.mockImplementationOnce(
      (_target, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    const preparing = expect(acquire({ host: "slow" })).rejects.toMatchObject(
      cancelled,
    );
    mocks.testLogin.mockImplementation(
      (_target: SshTarget, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("login aborted"));
          });
        }),
    );
    const login = expect(manager.testLogin(lab)).rejects.toThrow("aborted");
    await setImmediate();
    const closed = manager.close();
    expect(manager.close()).toBe(closed);
    await Promise.all([preparing, login]);
    expect(lease.revoked.aborted).toBe(true);
    await expect(acquire()).rejects.toMatchObject(cancelled);
    peers[0].reply(2, {});
    await expect(sent).resolves.toEqual({});
    await closed;
  });

  it("stops waiting for a process that never exits", async () => {
    prepare.mockImplementation(() => connect({ lingers: true }));
    await acquire();
    const done = vi.fn();
    void manager.close().then(done);
    await vi.advanceTimersByTimeAsync(2999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
  });
});
