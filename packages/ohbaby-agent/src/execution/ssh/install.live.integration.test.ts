import { expect, it } from "vitest";
import { withDevice } from "./live.test-utils.js";

it.runIf(process.env.OHBABY_SSH_EXEC_TEST_HOST)(
  "uses one unpacked Linux executable across simultaneous authorized leases and replaces a lost SSH process",
  async () => {
    await withDevice(
      async ({ pool, target, root, run, disconnect, uploads }) => {
        const signal = new AbortController().signal;
        const acquire = (): ReturnType<typeof pool.acquire> =>
          pool.acquire(target, signal, () => undefined);
        const start = performance.now();
        const [a, b] = await Promise.all([acquire(), acquire()]);
        const ready = performance.now();
        expect(a.client).toBe(b.client);
        expect(a.client.info.platform).toBe("linux");
        expect(uploads()).toBe(1);
        const record = await run('cat "$OHBABY_HOME/execute/install.json"');
        const copy = JSON.parse(record) as {
          current: { id: string; sha256: string };
        };
        expect(copy.current.id).toMatch(/^[0-9a-f]{32}$/);
        a.release();
        b.check();
        await b.client.request("fs.stat", {
          root,
          path: root,
          noFollow: false,
        });
        await disconnect();
        expect(b.revoked.aborted).toBe(true);
        b.release();
        const c = await acquire();
        expect(c.client).not.toBe(b.client);
        expect(uploads()).toBe(1);
        expect(await run('cat "$OHBABY_HOME/execute/install.json"')).toBe(
          record,
        );
        const closed = performance.now();
        c.release();
        await pool.close();
        const lock = `"$OHBABY_HOME/execute/locks/${copy.current.id}.lock"`;
        await run(`test -f ${lock}; flock -w 3 -x ${lock} true`);
        process.stdout.write(
          JSON.stringify({
            target: "linux-" + a.client.info.arch,
            copy: copy.current.id,
            sha256: copy.current.sha256,
            prepareMs: Math.round(ready - start),
            lockConfirmedWithinMs: Math.round(performance.now() - closed),
          }) + "\n",
        );
      },
    );
  },
  180_000,
);
