import { randomBytes } from "node:crypto";
import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import type { ExecClient } from "../remote/client.js";
import { remoteFiles } from "../remote/files.js";
import { prepareExecutor } from "./deploy.js";
import * as ssh from "./openssh.js";
import { Preparation } from "./preparation.js";

// A separate opt-in alias. Use the same PowerShell gate and inherited
// binary handles as production. Do not change profile or SSH settings.
const host = process.env.OHBABY_SSH_WINDOWS_TEST_HOST;
const name = "测试 file.txt";
it.runIf(host)(
  "runs and cancels PowerShell, then reads a Unicode path through the same Windows copy",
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
    const command = async (script: string): Promise<string> => {
      const prep = new Preparation(target, signal, () => undefined);
      try {
        await prep.login();
        if (!prep.windows) throw new Error("Expected a Windows device");
        return (await prep.run(prefix + script)).trim();
      } finally {
        await prep.finish(false);
      }
    };
    const root = await command(
      "New-Item -ItemType Directory -Path $base -ErrorAction Stop | Out-Null; [Console]::WriteLine($base)",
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
          const { client } = ready;
          expect(client.info).toMatchObject({
            platform: "win32",
            arch: "x64",
            cleanupMode: "windowsJob",
          });
          const stat = await client.request("fs.stat", {
            root,
            path: root,
            noFollow: false,
          });
          expect(stat.kind).toBe("directory");
          if (round === 0) {
            await checkPowerShell(client, root);
          } else {
            const files = remoteFiles(client, { root, fsId: "ssh:windows" });
            expect(
              (await files.readdir(root)).map((entry) => entry.name),
            ).toContain(name);
            const bytes = await files.readBounded({
              filePath: win32.join(root, name),
              limit: 64,
              label: "Read",
            });
            expect(Buffer.from(bytes).toString()).toBe("a & b");
          }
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

async function checkPowerShell(
  client: ExecClient,
  root: string,
): Promise<void> {
  const shell = client.info.shellPath;
  if (!shell || !/(powershell|pwsh)\.exe$/i.test(shell))
    throw new Error("Expected a PowerShell executable");
  const options = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
  // Create the marker only in the disposable directory, then read
  // it on the second connection using Windows paths on any host.
  const created = await client.request("exec", {
    root,
    cwd: root,
    file: shell,
    args: [
      ...options,
      `[IO.File]::WriteAllText((Join-Path $PWD '${name}'), 'a & b'); exit 7`,
    ],
  });
  expect(created).toMatchObject({
    exitCode: 7,
    cleanup: "confirmed",
  });
  const controller = new AbortController();
  let output = "";
  const stopped = await client.request(
    "exec",
    {
      root,
      cwd: root,
      file: shell,
      args: [...options, "Write-Output 'ready'; Start-Sleep 30; exit 42"],
    },
    {
      signal: controller.signal,
      onEvent(kind, data) {
        if (kind !== "stdout") return;
        output += Buffer.from(String(data.base64), "base64").toString();
        if (output.includes("ready")) controller.abort();
      },
    },
  );
  expect(controller.signal.aborted).toBe(true);
  expect(stopped.cleanup).toBe("confirmed");
  expect(stopped.exitCode).not.toBe(42);
}
