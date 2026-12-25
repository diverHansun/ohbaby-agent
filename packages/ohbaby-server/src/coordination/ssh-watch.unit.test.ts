import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ssh } from "ohbaby-agent";
import { SshWatch } from "./ssh-watch.js";

const target = {
  host: "pi",
  expectedIdentity: { account: "pi", fingerprint: "test" },
};
let watch: SshWatch;
let controller: AbortController;
beforeEach(() => {
  vi.useFakeTimers();
  watch = new SshWatch();
  controller = new AbortController();
});
afterEach(() => {
  controller.abort();
  watch.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("never dials on open, shares recovery, and stops after the last subscriber leaves", async () => {
  const login = vi
    .spyOn(Ssh.connections, "testLogin")
    .mockRejectedValueOnce(new Ssh.SshLoginError("login", "NETWORK"))
    .mockResolvedValue(target.expectedIdentity);
  const first = await watch.watch(target, undefined, controller.signal);
  expect(first.state).toBe("idle");
  const wait = watch.watch(target, first.revision, controller.signal);
  expect(login).not.toHaveBeenCalled();
  watch.lost(target);
  const offline = await wait;
  expect(offline.state).toBe("offline");
  const a = watch.watch(target, offline.revision, controller.signal);
  const b = watch.watch(target, offline.revision, controller.signal);
  await vi.advanceTimersByTimeAsync(1);
  expect(login).toHaveBeenCalledTimes(1);
  controller.abort();
  await Promise.all([a, b]);
  await vi.advanceTimersByTimeAsync(35000);
  expect(login).toHaveBeenCalledTimes(1);
  const resumed = watch.watch(
    target,
    offline.revision,
    new AbortController().signal,
  );
  await vi.advanceTimersByTimeAsync(1);
  expect((await resumed).state).toBe("online");
  expect(login).toHaveBeenCalledTimes(2);
});

it("does not deploy an executor for a lost terminal or retry an identity mismatch", async () => {
  const login = vi
    .spyOn(Ssh.connections, "testLogin")
    .mockRejectedValue(new Ssh.SshLoginError("identity", "MISMATCH"));
  const acquire = vi.spyOn(Ssh.connections, "acquire");
  await watch.watch(target, undefined, controller.signal);
  watch.lost(target);
  const poll = watch.watch(target, 1, controller.signal);
  await vi.advanceTimersByTimeAsync(61000);
  expect(await poll).toMatchObject({ state: "unavailable", code: "MISMATCH" });
  expect(
    (await watch.watch(target, undefined, controller.signal, true)).state,
  ).toBe("offline");
  expect(acquire).not.toHaveBeenCalled();
  expect(login).toHaveBeenCalledTimes(1);
});

it("reacquires a dropped executor and immediately releases the lease", async () => {
  const release = vi.fn();
  const acquire = vi
    .spyOn(Ssh.connections, "acquire")
    .mockResolvedValue({ release } as unknown as Ssh.SshLease);
  await watch.watch(target, undefined, controller.signal);
  watch.lost(target, true);
  const poll = watch.watch(target, 1, controller.signal);
  await vi.advanceTimersByTimeAsync(1);
  expect((await poll).state).toBe("online");
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
});

it("keeps a slow handshake alive across the regular watch interval", async () => {
  const login = vi
    .spyOn(Ssh.connections, "testLogin")
    .mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25000));
      return target.expectedIdentity;
    });
  await watch.watch(target, undefined, controller.signal);
  watch.lost(target);
  const poll = watch.watch(target, 1, controller.signal);
  await vi.advanceTimersByTimeAsync(26000);
  expect((await poll).state).toBe("online");
  expect(login).toHaveBeenCalledTimes(1);
});

it("leaves a live terminal usable after an independent executor failure", async () => {
  watch.close();
  watch = new SshWatch(() => true);
  await watch.watch(target, undefined, controller.signal);
  watch.lost(target, true);
  expect((await watch.watch(target, undefined, controller.signal)).state).toBe(
    "idle",
  );
});
