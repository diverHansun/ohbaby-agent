import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// How install.sh treats the records of an earlier service. The private Node is
// already in place, so these cases need neither a mirror nor a port.
const exec = promisify(execFile);
const installScript = resolve("packages/ohbaby-cli/install.sh");
const nodeVersion = "24.22.3";
// "old" and "plain" come without daemon-check.js.
const old = "0.0.0-install.1";
const plain = "0.0.0-install.2";
const checked = "0.0.0-install.3";
const next = "0.0.0-install.4";
const deadPid = 2147483647;
const token = "instance-token";
const secret = "not-a-real-secret";
const reminder = "did not confirm its cleanup";
const occupied = "quit the ohbaby app";
const unverified = "Cannot verify the last ohbaby service";
const changed = "changed during the installation";
const utilities = [
  "awk",
  "basename",
  "cat",
  "chmod",
  "dirname",
  "grep",
  "ldd",
  "ls",
  "mkdir",
  "mktemp",
  "mv",
  "od",
  "rm",
  "rmdir",
  "sed",
  "sh",
  "sha256sum",
  "shasum",
  "uname",
];

function systemTool(name: string): string | undefined {
  return ["/usr/bin", "/bin"]
    .map((directory) => join(directory, name))
    .find(existsSync);
}

it("keeps the report reader identical in both installers and safe for Windows PowerShell", async () => {
  const [shell, powershell] = await Promise.all(
    ["install.sh", "install.ps1"].map(async (name) =>
      (await readFile(resolve("packages/ohbaby-cli", name), "utf8")).replaceAll(
        "\r\n",
        "\n",
      ),
    ),
  );
  const program = /<<'JS'\n(.+?)\nJS\n/su.exec(shell)?.[1];
  expect(program).toBeDefined();
  expect(program).not.toContain('"');
  expect(/\$cleanupReader = @'\n(.+?)\n'@\n/su.exec(powershell)?.[1]).toBe(
    program,
  );
});

describe.skipIf(process.platform === "win32")(
  "POSIX installer with earlier service records",
  () => {
    let root: string;
    let home: string;
    let installDir: string;
    let ohbabyHome: string;
    let server: string;
    let calls: string;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), "ohbaby-install-daemon-"));
      home = join(root, "home");
      ohbabyHome = join(home, "配 置'home");
      server = join(ohbabyHome, "server");
      installDir = join(root, "安 装'cli");
      calls = join(root, "checker-calls");
      await mkdir(server, { recursive: true });

      const runtime = join(installDir, "runtime", `node-v${nodeVersion}`);
      const npmBin = join(runtime, "lib", "node_modules", "npm", "bin");
      await mkdir(join(runtime, "bin"), { recursive: true });
      await mkdir(npmBin, { recursive: true });
      await writeFile(
        join(runtime, "bin", "node"),
        `#!/bin/sh
if [ "$1" = --version ]; then printf '%s\\n' v${nodeVersion}; exit 0; fi
exec "$TEST_REAL_NODE" "$@"
`,
        { mode: 0o755 },
      );
      // Installing can also change the records, as a service started meanwhile would.
      await writeFile(
        join(npmBin, "npm-cli.js"),
        `
const { mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [action, ...args] = process.argv.slice(2);
const version = args.find((arg) => arg.startsWith("ohbaby-cli@")).split("@")[1];
if (action === "view") {
  console.log(version);
} else {
  const dist = join(args[args.indexOf("--prefix") + 1], "node_modules", "ohbaby-cli", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "bin.js"), "console.log(" + JSON.stringify(version) + ")");
  if (version >= "${checked}") {
    writeFileSync(join(dist, "daemon-check.js"), \`
require("node:fs").appendFileSync(process.env.TEST_CALLS, JSON.stringify({
  version: \${JSON.stringify(version)}, home: process.env.OHBABY_HOME, args: process.argv.length - 2,
}) + "\\\\n");
const [output, code] = JSON.parse(process.env.TEST_VERDICT);
if (output) console.log(output);
process.exitCode = code;
\`);
  }
  for (const [name, content] of Object.entries(JSON.parse(process.env.TEST_CHANGES))) {
    const path = join(process.env.OHBABY_HOME, "server", name);
    if (content === null) rmSync(path); else writeFileSync(path, content);
  }
}
`,
      );
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    async function install(
      version: string,
      {
        changes = {},
        path = "/usr/bin:/bin",
        verdict = ["clear", 0],
      }: {
        changes?: Record<string, string | null>;
        path?: string;
        verdict?: [output: string, code: number];
      } = {},
    ): Promise<{ code: number; stderr: string }> {
      const env = {
        PATH: path,
        HOME: home,
        SHELL: "/bin/sh",
        OHBABY_HOME: ohbabyHome,
        OHBABY_DB_PATH: join(root, "ohbaby.db"),
        OHBABY_STORAGE_ROOT: join(root, "storage"),
        OHBABY_LOG_DIR: join(root, "logs"),
        OHBABY_NO_UPDATE_CHECK: "1",
        OHBABY_INSTALL_DIR: installDir,
        OHBABY_INSTALL_VERSION: version,
        // Any download attempt would fail instead of reaching the network.
        OHBABY_NODE_MIRROR: "file:///nonexistent",
        OHBABY_NON_INTERACTIVE: "1",
        OHBABY_NO_MODIFY_PATH: "1",
        TEST_CALLS: calls,
        TEST_CHANGES: JSON.stringify(changes),
        TEST_REAL_NODE: process.execPath,
        TEST_VERDICT: JSON.stringify(verdict),
      };
      const result = await exec("/bin/sh", [installScript], {
        env,
        timeout: 8_000,
      }).then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        (error: { code: number; stdout: string; stderr: string }) => error,
      );
      for (const hidden of [token, secret]) {
        expect(result.stdout + result.stderr).not.toContain(hidden);
      }
      // One line at most, whether it is a reminder or a refusal.
      expect(result.stderr).toMatch(/^(?:ohbaby installer: [^\n]*\n)?$/u);
      return { code: result.code, stderr: result.stderr };
    }

    const current = (): Promise<string | undefined> =>
      readFile(join(installDir, "current"), "utf8").then(
        (text) => text.trimEnd(),
        () => undefined,
      );

    const checkerCalls = async (): Promise<unknown[]> =>
      existsSync(calls)
        ? (await readFile(calls, "utf8"))
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line) as unknown)
        : [];

    async function refused(
      version: string,
      reason: string,
      options?: Parameters<typeof install>[1],
    ): Promise<void> {
      const before = await current();
      const result = await install(version, options);
      expect(result).toMatchObject({
        code: 1,
        stderr: expect.stringContaining(reason),
      });
      expect(await current()).toBe(before);
      expect(existsSync(`${installDir}.lock`)).toBe(false);
    }

    async function accepted(
      version: string,
      reason: "" | typeof reminder,
      options?: Parameters<typeof install>[1],
    ): Promise<void> {
      const result = await install(version, options);
      expect(result.code, result.stderr).toBe(0);
      if (reason) expect(result.stderr).toContain(reason);
      else expect(result.stderr).toBe("");
      expect(await current()).toBe(version);
    }

    const record = (value: unknown): string => JSON.stringify(value, null, 2);
    const lock = (fields: object = {}): string =>
      record({ pid: deadPid, token, startedAt: 1, ...fields });
    const state = (status: string, fields: object = {}): string =>
      record({
        status,
        pid: deadPid,
        pidToken: token,
        host: "127.0.0.1",
        port: 80,
        authToken: secret,
        updatedAt: 2,
        ...fields,
      });
    const report = (status: string, fields: object = {}): string =>
      record({
        pid: deadPid,
        pidToken: token,
        recordedAt: 3,
        cleanup: { status, errors: [] },
        ...fields,
      });
    const legacyReport = `daemon-state.json.shutdown-${token}.json`;
    const write = (name: string, content: string): Promise<void> =>
      writeFile(join(server, name), content);

    async function toolPath(...extra: string[]): Promise<string> {
      const bin = await mkdtemp(join(root, "tools-"));
      for (const name of [...utilities, ...extra]) {
        const tool = name === "node" ? process.execPath : systemTool(name);
        if (tool) await symlink(tool, join(bin, name));
      }
      return bin;
    }

    describe.each(["perl", "node", "python3"])("read with %s", (reader) => {
      it.skipIf(reader !== "node" && !systemTool(reader))(
        "refuses a live or ambiguous PID in the lock and in every state",
        async () => {
          const path = await toolPath(reader);
          const live = { pid: process.pid };
          for (const status of ["running", "stopping", "stopped", "crashed"]) {
            await write("daemon-state.json", state(status, live));
            await refused(old, occupied, { path });
          }
          for (const fields of [{ pid: null }, { pid: 0 }, { pid: "7" }]) {
            await write("daemon-state.json", state("stopped", fields));
            await refused(old, "Cannot parse daemon metadata", { path });
          }
          await write("daemon-state.json", state("stopped"));
          await write("daemon.pid", lock(live));
          await refused(old, occupied, { path });
          for (const damaged of ['{"pid":', lock({ startToken: "" })]) {
            await write("daemon.pid", damaged);
            await refused(old, "Cannot parse daemon metadata", { path });
          }

          // The older format could leave the PID out of a final state.
          await write(
            "daemon-state.json",
            state("stopped", { pid: undefined }),
          );
          await write("daemon.pid", lock());
          await refused(old, "Cannot verify which service wrote", { path });
          await rm(join(server, "daemon.pid"));
          await accepted(old, reminder, { path });

          // A marker asks the checker, which this release does not have.
          await write(
            "daemon-state.json",
            state("stopped", { ...live, startToken: "test:1" }),
          );
          await refused(plain, occupied, { path });
        },
      );
    });

    it("reads records with the private Node when the system has no JSON reader", async () => {
      await accepted(old, "");
      const path = await toolPath();
      await write("daemon.pid", lock({ pid: process.pid }));
      await refused(plain, occupied, { path });
      await write("daemon.pid", lock());
      await accepted(plain, reminder, { path });
    });

    it("accepts a reused PID only on a clear answer from the installed checker", async () => {
      const reused = { pid: process.pid, startToken: "test:1" };
      await accepted(checked, "");
      expect(await checkerCalls()).toEqual([]);

      await write("daemon-state.json", state("stopped", { pid: process.pid }));
      await refused(next, occupied);
      expect(await checkerCalls()).toEqual([]);

      await write("daemon-state.json", state("running", reused));
      await write("daemon.pid", lock(reused));
      for (const verdict of [
        ["blocked", 1],
        ["blocked", 0],
        ["clear", 1],
        ["", 0],
        ["", 1],
        ["clear\nclear", 0],
      ] as [string, number][]) {
        await refused(next, occupied, { verdict });
      }
      await rm(calls);
      await accepted(next, reminder, { verdict: ["notice", 0] });
      const asked = await checkerCalls();
      expect(asked[0]).toEqual({ version: checked, home: ohbabyHome, args: 0 });
      expect(asked.at(-1)).toEqual({
        version: next,
        home: await realpath(ohbabyHome),
        args: 0,
      });
      // The installed checker still helps when returning to a release without one.
      await accepted(plain, reminder, { verdict: ["risk", 0] });
    });

    it("follows the checker of the new release before switching", async () => {
      await accepted(old, "");
      await write("daemon-state.json", state("stopped"));
      await write("daemon-shutdown.json", report("confirmed"));
      for (const verdict of [
        ["blocked", 1],
        ["", 1],
      ] as [string, number][]) {
        await refused(checked, unverified, { verdict });
      }
      await accepted(checked, "", { verdict: ["clear", 0] });
      await accepted(next, reminder, { verdict: ["risk", 0] });
    });

    it("reminds once about unfinished cleanup when no checker is available", async () => {
      const unclean: [string, Record<string, string>][] = [
        [old, { "daemon-state.json": state("running"), "daemon.pid": lock() }],
        [
          plain,
          {
            "daemon-state.json": state("stopped"),
            "daemon-shutdown.json": report("unconfirmed"),
          },
        ],
        [
          old,
          {
            "daemon-state.json": state("crashed"),
            "daemon-shutdown.json": report("confirmed", { pidToken: "other" }),
          },
        ],
        [plain, { "daemon.pid": lock() }],
        [old, { "daemon-shutdown.json": report("unconfirmed") }],
      ];
      for (const [version, records] of unclean) {
        for (const [name, content] of Object.entries(records))
          await write(name, content);
        await accepted(version, reminder);
        for (const [name, content] of Object.entries(records)) {
          expect(await readFile(join(server, name), "utf8")).toBe(content);
          await rm(join(server, name));
        }
      }

      await write("daemon-shutdown.json", report("confirmed"));
      await accepted(plain, "");
      await write("daemon-state.json", state("stopped"));
      await accepted(old, "");
      await rm(join(server, "daemon-shutdown.json"));
      await write(legacyReport, report("confirmed"));
      await accepted(plain, "");
    });

    it("waits for the recorded process itself, not for its lock or report", async () => {
      await accepted(old, "");
      const service = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
      const exited = once(service, "exit");
      try {
        const run = { pid: service.pid };
        await write("daemon-state.json", state("stopped", run));
        await write("daemon-shutdown.json", report("confirmed", run));
        await refused(plain, occupied);
      } finally {
        service.kill();
        await exited;
      }
      await accepted(plain, "");
    });

    it("does not treat a damaged, contradictory or unreadable report as missing", async () => {
      await accepted(old, "");
      await write("daemon-state.json", state("stopped", { startToken: "a:1" }));
      for (const damaged of [
        "",
        "null",
        '{"pid":',
        report("unknown"),
        report("confirmed", { pid: 7 }),
        report("confirmed", { cleanup: { status: "confirmed" } }),
        report("confirmed", { recordedAt: undefined }),
      ]) {
        await write("daemon-shutdown.json", damaged);
        await refused(plain, unverified);
      }
      await write("daemon-shutdown.json", report("confirmed"));
      await write(
        "daemon-state.json",
        state("stopped", { pidToken: undefined }),
      );
      await refused(plain, unverified);
      await write("daemon-state.json", state("stopped", { startToken: "a:1" }));
      await write("daemon.pid", lock({ startToken: "a:2" }));
      await refused(plain, unverified);
      await rm(join(server, "daemon.pid"));

      for (const damaged of [
        '{"pid":',
        report("confirmed", { pidToken: "other" }),
      ]) {
        await write(legacyReport, damaged);
        await refused(plain, unverified);
      }
      if (process.getuid?.() !== 0) {
        await chmod(join(server, legacyReport), 0);
        await refused(plain, "Cannot read daemon metadata");
      }
    });

    it("keeps the old version when any record changes during preparation", async () => {
      // A first installation has nothing to compare with except the absence.
      await refused(old, changed, { changes: { "daemon.pid": lock() } });
      await rm(join(server, "daemon.pid"));
      await accepted(old, "");

      await write("daemon-state.json", state("stopped"));
      await write("daemon-shutdown.json", report("confirmed"));
      const cases: Record<string, string | null>[] = [
        { "daemon-shutdown.json": report("unconfirmed") },
        { "daemon-shutdown.json": null },
        { "daemon-state.json": state("stopped", { updatedAt: 9 }) },
        { "daemon.pid": lock() },
        { [legacyReport]: report("confirmed") },
      ];
      for (const changes of cases) {
        await rm(join(installDir, "releases", checked), {
          recursive: true,
          force: true,
        });
        await refused(checked, changed, { changes });
        await rm(join(server, "daemon.pid"), { force: true });
        await rm(join(server, legacyReport), { force: true });
        await write("daemon-state.json", state("stopped"));
        await write("daemon-shutdown.json", report("confirmed"));
      }
      await rm(join(installDir, "releases", checked), { recursive: true });
      await refused(checked, occupied, {
        changes: { "daemon.pid": lock({ pid: process.pid }) },
      });
      await rm(join(server, "daemon.pid"));
      await accepted(checked, "");
    });
  },
);
