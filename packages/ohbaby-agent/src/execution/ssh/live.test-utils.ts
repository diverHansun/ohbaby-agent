import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import * as ssh from "./openssh.js";
import { Preparation } from "./preparation.js";
import { SshConnections } from "./connections.js";
import { prepareExecutor } from "./deploy.js";
import { readRelease } from "./release.js";
import type { SshTarget } from "./target.js";

interface LiveFixture {
  target: SshTarget;
  root: string;
  pool: SshConnections;
  uploads: () => number;
  disconnect: () => Promise<void>;
  run: (script: string) => Promise<string>;
}

// Opt-in Linux target only. Override OHBABY_HOME inside each verified command,
// never in the user's dotfiles, SSH configuration or normal install directory.
export async function withDevice(
  runTest: (device: LiveFixture) => Promise<void>,
): Promise<void> {
  const host = process.env.OHBABY_SSH_EXEC_TEST_HOST;
  const pkg = process.env.OHBABY_EXEC_PACKAGE_ROOT;
  if (!host || !pkg)
    throw new Error("A trusted SSH alias and unpacked release are required");
  const release = readRelease(pkg);
  const signal = new AbortController().signal;
  const expectedIdentity = await ssh.testLogin({ host }, signal);
  const target = { host, expectedIdentity };
  const dir = "/tmp/ohbaby-delivery-" + randomBytes(16).toString("hex");
  const root = dir + "/project";
  const original = ssh.openVerified;
  let uploads = 0;
  let transport: ssh.VerifiedChannel | undefined;
  const pool = new SshConnections({
    version: (): string => release.version,
    prepare: (t, s, c, start): ReturnType<typeof prepareExecutor> =>
      prepareExecutor(t, s, c, pkg, undefined, start),
  });
  const run = async (script: string): Promise<string> => {
    const prep = new Preparation(target, signal, () => undefined);
    try {
      await prep.login();
      if (prep.windows) throw new Error("This test requires Linux");
      return await prep.run(script, undefined, 1024 * 1024);
    } finally {
      await prep.finish(false);
    }
  };
  const make = `umask 077; test "$(uname -s)" = Linux; mkdir '${dir}'; mkdir '${root}'; printf remote > '${root}/note.txt'`;
  await run(make);
  const intercept = vi
    .spyOn(ssh, "openVerified")
    .mockImplementation(async (t, w, script, s, g) => {
      if (
        w ||
        t.host !== host ||
        t.expectedIdentity.account !== expectedIdentity.account ||
        t.expectedIdentity.fingerprint !== expectedIdentity.fingerprint
      )
        throw new Error("Unexpected SSH destination");
      const channel = await original(
        t,
        w,
        `export OHBABY_HOME='${dir}/data'; ` + script,
        s,
        g,
      );
      if (script.includes("cat >&3")) uploads++;
      if (script.includes("--managed")) transport = channel;
      return channel;
    });
  try {
    await runTest({
      target,
      root,
      pool,
      run,
      uploads: (): number => uploads,
      disconnect: async (): Promise<void> => {
        if (!transport) throw new Error("No managed channel");
        await transport.close();
        await transport.closed;
      },
    });
  } finally {
    intercept.mockRestore();
    await pool.close();
    await run(`rm -rf -- '${dir}'; test ! -e '${dir}'`);
  }
}
