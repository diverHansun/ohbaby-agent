import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { prepareExecutor } from "./deploy.js";
import * as ssh from "./openssh.js";
import { Preparation } from "./preparation.js";

// A separate opt-in alias. Use the same PowerShell gate and inherited
// binary handles as production. Do not change profile or SSH settings.
const host = process.env.OHBABY_SSH_WINDOWS_TEST_HOST;
it.runIf(host)(
  "starts the unpacked Windows executable and reuses the original copy",
  async () => {
    const pkg = process.env.OHBABY_EXEC_PACKAGE_ROOT;
    if (!host || !pkg)
      throw new Error("Windows SSH alias and unpacked release required");
    const signal = new AbortController().signal;
    const target = {
      host,
      expectedIdentity: await ssh.testLogin({ host }, signal),
    };
    const id = randomBytes(16).toString("hex");
    const prefix = String.raw`
$base=Join-Path ([IO.Path]::GetTempPath()) 'ohbaby test ${id}'
if($base -notmatch '^[a-z]:[\\/]'){exit 40}
$env:OHBABY_HOME=$base
`;
    const command = async (script: string): Promise<void> => {
      const prep = new Preparation(target, signal, () => undefined);
      try {
        await prep.login();
        if (!prep.windows) throw new Error("Expected a Windows device");
        await prep.run(prefix + script);
      } finally {
        await prep.finish(false);
      }
    };
    await command(
      "New-Item -ItemType Directory -Path $base -ErrorAction Stop | Out-Null",
    );
    const original = ssh.openVerified;
    let uploads = 0;
    const mock = vi
      .spyOn(ssh, "openVerified")
      .mockImplementation((t, w, script, s, g) => {
        if (!w || t.host !== host) throw new Error("Unexpected test target");
        if (script.includes("$stdin.CopyTo")) uploads++;
        return original(t, w, prefix + script, s, g);
      });
    try {
      for (let round = 0; round < 2; round++) {
        const ready = await prepareExecutor(
          target,
          signal,
          () => undefined,
          pkg,
        );
        try {
          expect(ready.client.info.platform).toBe("win32");
          const root = ready.client.info.home;
          const stat = await ready.client.request("fs.stat", {
            root,
            path: root,
            noFollow: false,
          });
          expect(stat.kind).toBe("directory");
        } finally {
          await ready.client.close();
          await ready.closed;
        }
      }
      expect(uploads).toBe(1);
    } finally {
      mock.mockRestore();
      await command(
        "Remove-Item -Recurse -Force -LiteralPath $base; if(Test-Path -LiteralPath $base){exit 1}",
      );
    }
  },
  180_000,
);
