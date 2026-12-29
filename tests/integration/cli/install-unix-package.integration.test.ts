import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Prebuilt packages in install.sh, for a full installation and for the
// prepare-only mode of the desktop app. Both servers are local directories read
// through file:// URLs, so these cases need neither a port nor the network.
const exec = promisify(execFile);
const installScript = resolve("packages/ohbaby-cli/install.sh");
const nodeVersion = "24.22.3";
const activeNode = "24.0.0";
const active = "0.1.27";
const target = "0.1.28";
const deadPid = 2147483647;
const platform = `${process.platform}-${process.arch}`;
const shells = [
  ...new Map(
    ["/bin/sh", "/bin/dash"]
      .filter((shell) => existsSync(shell))
      .map((shell) => [realpathSync(shell), shell]),
  ).values(),
];

const packageName = (version: string): string =>
  `ohbaby-cli-${version}-${platform}.tar.gz`;
const sha256 = async (path: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

it("declares the prepare-only mode near the top of the script", async () => {
  const [, marker] = (await readFile(installScript, "utf8")).split("\n");
  expect(marker).toBe("# ohbaby-prepare-v1");
});

describe.skipIf(
  !["darwin-arm64", "linux-x64", "linux-arm64"].includes(platform),
)("POSIX installer with prebuilt packages", () => {
  let root: string;
  let home: string;
  let installDir: string;
  let releases: string;
  let runtime: string;
  let launcher: string;
  let lock: string;
  let server: string;
  let npmCalls: string;
  let tools: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ohbaby-install-package-"));
    home = join(root, "home");
    installDir = join(root, "安 装'cli");
    releases = join(installDir, "releases");
    runtime = join(installDir, "runtime");
    launcher = join(home, ".local", "bin", "ohbaby");
    lock = `${installDir}.lock`;
    server = join(root, "download");
    npmCalls = join(root, "npm-calls");
    tools = join(root, "tools");
    await mkdir(join(home, ".ohbaby", "server"), { recursive: true });
    await mkdir(tools);
    // The real ps may be unavailable in a sandbox and would list other tests.
    await writeFile(
      join(tools, "ps"),
      `#!/bin/sh\n[ -n "\${TEST_PS+set}" ] || exit 1\nprintf '%s\\n' "$TEST_PS"\n`,
      { mode: 0o755 },
    );

    const mirror = join(root, "node", `v${nodeVersion}`);
    await mkdir(mirror, { recursive: true });
    await writeNode(join(root, "node-fixture"), nodeVersion);
    const sums: string[] = [];
    for (const extension of ["tar.gz", "tar.xz"]) {
      const name = `node-v${nodeVersion}-${platform}.${extension}`;
      const file = join(mirror, name);
      await exec("tar", ["-czf", file, "-C", root, "node-fixture"]);
      sums.push(`${await sha256(file)}  ${name}\n`);
    }
    await writeFile(join(mirror, "SHASUMS256.txt"), sums.join(""));
    await publish(target);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeNode(directory: string, version: string): Promise<void> {
    const npmBin = join(directory, "lib", "node_modules", "npm", "bin");
    await mkdir(join(directory, "bin"), { recursive: true });
    await mkdir(npmBin, { recursive: true });
    await writeFile(
      join(directory, "bin", "node"),
      `#!/bin/sh
if [ "$1" = --version ]; then printf '%s\\n' v${version}; exit 0; fi
exec "$TEST_REAL_NODE" "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      join(npmBin, "npm-cli.js"),
      `
const [action, spec] = process.argv.slice(2);
require("node:fs").appendFileSync(process.env.TEST_NPM_CALLS, action + "\\n");
if (action !== "view") process.exit(1);
console.log(spec.replace("ohbaby-cli@", "").replace("latest", "${target}"));
`,
    );
  }

  // The verification step runs this file, so it can also change the
  // installation the way another program would in the meantime.
  async function writeCli(directory: string, version: string): Promise<void> {
    const dist = join(directory, "node_modules", "ohbaby-cli", "dist");
    await mkdir(dist, { recursive: true });
    await writeFile(
      join(dist, "bin.js"),
      `
if (process.env.TEST_UNINSTALL)
  require("node:fs").rmSync(${JSON.stringify(installDir)}, { recursive: true });
if (process.env.TEST_SWITCH_TO)
  require("node:fs").writeFileSync(${JSON.stringify(join(installDir, "current"))}, process.env.TEST_SWITCH_TO + "\\n");
console.log(${JSON.stringify(version)});
`,
    );
    await writeFile(join(dist, "helper"), "#!/bin/sh\n", { mode: 0o755 });
  }

  /** Publishes a release and returns its directory on the fake server. */
  async function publish(version: string, reported = version): Promise<string> {
    const directory = join(server, `v${version}`);
    const content = join(root, `content-${version}`);
    await mkdir(directory, { recursive: true });
    await writeCli(content, reported);
    const archive = join(directory, packageName(version));
    await exec("tar", ["-czf", archive, "-C", content, "node_modules"]);
    await writeFile(
      join(directory, "SHA256SUMS"),
      `${"0".repeat(64)}  ohbaby-agent-${version}-mac-arm64.dmg\n${await sha256(archive)}  ${packageName(version)}\n`,
    );
    return directory;
  }

  /** Lays out a script installation without running the installer. */
  async function addRelease(version: string, node = activeNode): Promise<void> {
    await writeCli(join(releases, version), version);
    await writeFile(join(releases, version, "node-version"), node + "\n");
    if (!existsSync(join(runtime, `node-v${node}`)))
      await writeNode(join(runtime, `node-v${node}`), node);
  }

  async function activate(version: string): Promise<void> {
    await addRelease(version);
    await writeFile(join(installDir, "current"), version + "\n");
  }

  function environment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      PATH: `${tools}:/usr/bin:/bin`,
      HOME: home,
      SHELL: "/bin/zsh",
      OHBABY_INSTALL_DIR: installDir,
      OHBABY_INSTALL_VERSION: target,
      OHBABY_NODE_MIRROR: `file://${join(root, "node")}`,
      OHBABY_RELEASE_BASE_URL: `file://${server}`,
      OHBABY_NON_INTERACTIVE: "1",
      TEST_NPM_CALLS: npmCalls,
      TEST_REAL_NODE: process.execPath,
      ...overrides,
    };
  }

  const prepareMode = (
    overrides: NodeJS.ProcessEnv = {},
  ): NodeJS.ProcessEnv => ({
    OHBABY_PREPARE_ONLY: "1",
    OHBABY_EXPECTED_CURRENT: active,
    ...overrides,
  });

  async function run(
    overrides: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return exec("sh", [installScript], {
      env: environment(overrides),
      timeout: 8_000,
    }).then(
      (output) => ({ code: 0, ...output }),
      (error: { code: number; stdout: string; stderr: string }) => ({
        code: error.code,
        stdout: error.stdout,
        stderr: error.stderr,
      }),
    );
  }

  const prepare = (
    overrides?: NodeJS.ProcessEnv,
  ): Promise<{ code: number; stdout: string; stderr: string }> =>
    run(prepareMode(overrides));

  const currentVersion = async (): Promise<string> =>
    (await readFile(join(installDir, "current"), "utf8")).trimEnd();
  const npmLog = (): Promise<string> =>
    readFile(npmCalls, "utf8").catch(() => "");
  const names = async (directory: string): Promise<string[]> =>
    (await readdir(directory)).sort();

  /** Every path below a directory with its size, mode and inode. */
  async function snapshot(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { recursive: true });
    return Promise.all(
      entries.sort().map(async (name) => {
        const { ino, mode, size } = await stat(join(directory, name));
        return [name, ino, mode, size].join(" ");
      }),
    );
  }

  /** Preparations work beside the installation, which an uninstall may remove. */
  const workDirectories = async (): Promise<string[]> =>
    (await readdir(root)).filter((name) => name.includes(".prepare-"));

  /** A failed run must leave no lock or temporary directory behind. */
  async function expectRefused(
    result: { code: number; stderr: string },
    reason: string,
  ): Promise<void> {
    expect(result.stderr).toContain(reason);
    expect(result.code).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(await workDirectories()).toEqual([]);
    if (existsSync(installDir)) {
      expect(
        (await readdir(installDir)).filter((name) => name.startsWith(".")),
      ).toEqual([]);
    }
  }

  async function eventually(check: () => Promise<void>): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        return await check();
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((done) => setTimeout(done, 25));
      }
    }
  }

  describe("full installation", () => {
    it("installs an exact version without npm and asks npm only for the latest one", async () => {
      const first = await run();
      expect(first).toMatchObject({ code: 0, stderr: "" });
      expect(first.stdout).toContain(
        `[3/4] Downloading ohbaby ${target} for ${platform}\n      ohbaby ${target}  `,
      );
      expect(await npmLog()).toBe("");
      expect(await currentVersion()).toBe(target);
      const { stdout } = await exec(launcher, ["--version"], {
        env: environment({ OHBABY_INSTALL_DIR: undefined }),
      });
      expect(stdout).toBe(target + "\n");
      const helper = "node_modules/ohbaby-cli/dist/helper";
      expect(
        (await stat(join(releases, target, helper))).mode & 0o100,
      ).toBeTruthy();
      expect(await names(installDir)).toEqual([
        "current",
        "releases",
        "runtime",
      ]);

      await rm(installDir, { recursive: true });
      const latest = await run({ OHBABY_INSTALL_VERSION: undefined });
      expect(latest).toMatchObject({ code: 0, stderr: "" });
      expect(await npmLog()).toBe("view\n");
      expect(await currentVersion()).toBe(target);
    });

    it("keeps using npm before 0.1.28, including its prereleases", async () => {
      for (const version of ["0.1.9", active, `${target}-beta.1`]) {
        await rm(npmCalls, { force: true });
        const result = await run({ OHBABY_INSTALL_VERSION: version });
        expect(result.code).toBe(1);
        expect(await npmLog()).toBe("view\ninstall\n");
      }
      for (const version of ["0.1.100", "0.2.0-beta.1", "1.0.0"]) {
        await rm(npmCalls, { force: true });
        const result = await run({ OHBABY_INSTALL_VERSION: version });
        expect(result.stderr).toContain("SHA256SUMS");
        expect(await npmLog()).toBe("");
      }
    });

    it("keeps the active version and never falls back to npm when the package is bad", async () => {
      await activate(active);
      const directory = join(server, `v${target}`);
      const sums = join(directory, "SHA256SUMS");
      const archive = join(directory, packageName(target));
      const valid = await readFile(sums, "utf8");
      const [other, entry] = valid.trimEnd().split("\n");

      for (const [content, reason] of [
        [`${other}\n`, "does not list"],
        [`${valid}${entry}\n`, "does not list"],
        [valid.replace(/^.{64}(?=.*tar\.gz$)/mu, "a".repeat(64)), "SHA-256"],
      ]) {
        await writeFile(sums, content);
        await expectRefused(await run(), reason);
      }
      await writeFile(sums, valid);
      await rm(archive);
      await expectRefused(await run(), "Download failed");
      await rm(sums);
      await expectRefused(await run(), "Download failed");
      await publish(target, "9.9.9");
      await expectRefused(await run(), "did not pass the version check");

      expect(await npmLog()).toBe("");
      expect(await currentVersion()).toBe(active);
      expect(await names(releases)).toEqual([active]);
    });
  });

  describe("prepare only", () => {
    it("adds a release and its Node next to a running service", async () => {
      await activate(active);
      await writeFile(join(home, ".zshrc"), "# mine\n");
      await writeFile(
        join(home, ".ohbaby", "server", "daemon.pid"),
        JSON.stringify({ pid: process.pid, token: "live", startedAt: 1 }),
      );
      await expectRefused(await run(), "quit the ohbaby app");

      const homeBefore = await snapshot(home);
      const activeBefore = await snapshot(join(releases, active));
      const pointer = await stat(join(installDir, "current"));
      // The app has already verified the list, so the script must not refetch it.
      // A list written on Windows has CRLF line ends.
      const sums = join(root, "sums from app");
      const published = join(server, `v${target}`, "SHA256SUMS");
      await writeFile(
        sums,
        (await readFile(published, "utf8")).replaceAll("\n", "\r\n"),
      );
      await rm(published);

      const result = await prepare({
        OHBABY_RELEASE_SUMS: sums,
        OHBABY_INSTALL_ARCH: process.arch,
      });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      expect(result.stdout).toContain(
        `\nPrepared ohbaby ${target}. The active version is still ${active}.\n`,
      );
      expect(result.stdout).not.toContain("Activating");
      expect(await npmLog()).toBe("");
      expect(await names(releases)).toEqual([active, target]);
      expect(await names(runtime)).toEqual([
        `node-v${activeNode}`,
        `node-v${nodeVersion}`,
      ]);
      expect(
        await readFile(join(releases, target, "node-version"), "utf8"),
      ).toBe(nodeVersion + "\n");
      expect(existsSync(lock)).toBe(false);
      expect(await workDirectories()).toEqual([]);
      expect(await snapshot(home)).toEqual(homeBefore);
      expect(await snapshot(join(releases, active))).toEqual(activeBefore);
      expect(await currentVersion()).toBe(active);
      expect((await stat(join(installDir, "current"))).ino).toBe(pointer.ino);
      expect(await names(installDir)).toEqual([
        "current",
        "releases",
        "runtime",
      ]);
    });

    it("reuses a good candidate offline and replaces only a damaged inactive one", async () => {
      await activate(active);
      expect((await prepare()).code).toBe(0);
      const release = join(releases, target);
      const prepared = await stat(release);
      const offline = {
        OHBABY_RELEASE_BASE_URL: "file:///nonexistent",
        OHBABY_NODE_MIRROR: "file:///nonexistent",
      };
      expect(await prepare(offline)).toMatchObject({ code: 0, stderr: "" });
      expect((await stat(release)).ino).toBe(prepared.ino);

      const entry = "node_modules/ohbaby-cli/dist/bin.js";
      await writeFile(join(release, entry), "");
      await expectRefused(await prepare(offline), "Download failed");
      expect((await stat(release)).ino).toBe(prepared.ino);
      expect((await prepare()).code).toBe(0);
      expect(await readFile(join(release, entry), "utf8")).toContain(target);

      // A damaged Node that the active release does not need is replaced too.
      const node = join(runtime, `node-v${nodeVersion}`, "bin", "node");
      await writeFile(node, "#!/bin/sh\nexit 1\n");
      expect((await prepare()).code).toBe(0);
      expect(await readFile(node, "utf8")).toContain(nodeVersion);

      // Neither the active release nor its Node may be replaced.
      await writeFile(join(installDir, "current"), target + "\n");
      await writeFile(join(release, entry), "");
      const damaged = await snapshot(release);
      const activated = { OHBABY_EXPECTED_CURRENT: target };
      await expectRefused(
        await prepare(activated),
        "already the active version",
      );
      await expectRefused(await run(), "Repair that directory before retrying");
      expect(await snapshot(release)).toEqual(damaged);
      await publish("0.1.29");
      await writeFile(node, "#!/bin/sh\nexit 1\n");
      await expectRefused(
        await prepare({ ...activated, OHBABY_INSTALL_VERSION: "0.1.29" }),
        "does not run or is not built for",
      );
      expect(await readFile(node, "utf8")).toBe("#!/bin/sh\nexit 1\n");
      expect(await npmLog()).toBe("");
    });

    it("refuses unclear requests without falling through to an installation", async () => {
      await expectRefused(await prepare(), "There is no installation at");
      expect(existsSync(installDir)).toBe(false);

      await activate(active);
      const installed = await snapshot(installDir);
      const untouched = await snapshot(home);
      for (const [overrides, reason] of [
        [{ OHBABY_INSTALL_VERSION: undefined }, "needs exact versions"],
        [{ OHBABY_INSTALL_VERSION: "latest" }, "needs exact versions"],
        [{ OHBABY_INSTALL_VERSION: "../0.1.28" }, "needs exact versions"],
        [{ OHBABY_EXPECTED_CURRENT: undefined }, "needs exact versions"],
        [{ OHBABY_EXPECTED_CURRENT: "0.1.26" }, "no longer at ohbaby 0.1.26"],
        [{ OHBABY_INSTALL_VERSION: active }, "already the active version"],
        [{ OHBABY_INSTALL_VERSION: "0.1.26" }, "no prebuilt package"],
        [{ OHBABY_PREPARE_ONLY: "true" }, "must be 1 or unset"],
        [{ OHBABY_INSTALL_ARCH: "ia32" }, "OHBABY_INSTALL_ARCH is ia32"],
      ] as [NodeJS.ProcessEnv, string][]) {
        await expectRefused(await prepare(overrides), reason);
      }
      expect(await snapshot(installDir)).toEqual(installed);

      // An installation copied from another machine keeps its own Node.
      const node = join(runtime, `node-v${activeNode}`, "bin", "node");
      await writeFile(node, "#!/bin/sh\necho ia32\n");
      await expectRefused(await prepare(), "is not built for");
      expect(await names(runtime)).toEqual([`node-v${activeNode}`]);
      expect(await readFile(node, "utf8")).toBe("#!/bin/sh\necho ia32\n");
      await rm(join(releases, active), { recursive: true });
      await expectRefused(await prepare(), "is missing or no longer");
      expect(await names(releases)).toEqual([]);
      expect(await snapshot(home)).toEqual(untouched);
      expect(await npmLog()).toBe("");
    });

    it("stops at a busy lock or a pointer that moved, and recovers an expired lock", async () => {
      await activate(active);
      await mkdir(lock);
      await writeFile(join(lock, "pid"), `${String(process.pid)}\n`);
      const busy = await prepare();
      expect(busy).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("Install lock is active"),
      });
      expect(await readFile(join(lock, "pid"), "utf8")).toBe(
        `${String(process.pid)}\n`,
      );
      expect(await names(releases)).toEqual([active]);
      expect(await names(runtime)).toEqual([`node-v${activeNode}`]);
      expect(await names(installDir)).toEqual([
        "current",
        "releases",
        "runtime",
      ]);

      await writeFile(join(lock, "pid"), `${String(deadPid)}\n`);
      await expectRefused(
        await prepare({ TEST_SWITCH_TO: "0.1.26" }),
        `no longer at ohbaby ${active}`,
      );
      expect(await currentVersion()).toBe("0.1.26");
      expect(await names(releases)).toEqual([active]);
    });

    it("does not bring back an installation that is removed meanwhile", async () => {
      await activate(active);
      await expectRefused(
        await prepare({ TEST_UNINSTALL: "1" }),
        `no longer at ohbaby ${active}`,
      );
      expect(existsSync(installDir)).toBe(false);
    });

    it("lets two preparations of the same version run at once", async () => {
      await activate(active);
      const results = await Promise.all([prepare(), prepare()]);
      const codes = results.map((result) => result.code).sort();
      expect(codes[0], JSON.stringify(results)).toBe(0);
      expect(await prepare()).toMatchObject({ code: 0, stderr: "" });
      expect(await names(releases)).toEqual([active, target]);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(lock + ".reclaim")).toBe(false);
      expect(await currentVersion()).toBe(active);
    });

    // Renamed directories disappear in the background, so only names count here.
    const kept = async (directory: string): Promise<string[]> =>
      (await names(directory)).filter((name) => !name.startsWith(".trash-"));

    /** Adds releases by age. The pointer is written right after the active one. */
    async function addHistory(...versions: string[]): Promise<void> {
      const pointer = join(installDir, "current");
      let time = 1_000;
      for (const [index, version] of versions.entries()) {
        await addRelease(version, `24.0.${String(index)}`);
        const record = join(releases, version, "node-version");
        await utimes(record, ++time, time);
        if (version === active) {
          await writeFile(pointer, active + "\n");
          await utimes(pointer, ++time, time);
        }
      }
    }

    it("sets expired versions aside before the download and keeps the rest if it fails", async () => {
      // 0.1.31 was never active. 0.1.30 was, before a return to 0.1.27.
      const history = ["0.1.9", "0.1.30", "0.1.21", "0.1.26", active, "0.1.31"];
      await addHistory(...history);
      await mkdir(join(releases, "0.1.19.partial"));
      const offline = { OHBABY_RELEASE_BASE_URL: "file:///nonexistent" };

      await expectRefused(await prepare(offline), "Download failed");
      // Without a process list nothing can be called unused.
      expect(await kept(releases)).toEqual(
        [...history, "0.1.19.partial"].sort(),
      );

      const tail = "node_modules/ohbaby-cli/dist/bin.js";
      const result = await prepare({
        ...offline,
        TEST_PS: `/x/runtime/node-v24.0.2/bin/node /x/releases/0.1.21/${tail} serve`,
      });
      await expectRefused(result, "Download failed");
      expect(await kept(releases)).toEqual([
        "0.1.21",
        "0.1.26",
        active,
        "0.1.30",
      ]);
      expect(await kept(runtime)).toEqual([
        "node-v24.0.1",
        "node-v24.0.2",
        "node-v24.0.3",
        "node-v24.0.4",
      ]);
      expect(await currentVersion()).toBe(active);
    });

    it("keeps higher versions when none is below the active one", async () => {
      await addHistory("0.1.30", active);
      expect((await prepare({ TEST_PS: "" })).code).toBe(0);
      expect(await kept(releases)).toEqual([active, target, "0.1.30"]);
    });

    it("neither waits for the deletion nor leaves it running", async () => {
      await activate(active);
      const trash = join(releases, ".trash-0.1.20-1");
      const pidFile = join(root, "rm-pid");
      await mkdir(trash);
      await writeFile(
        join(tools, "rm"),
        `#!/bin/sh
case "$*" in *.trash-*) echo $$ > '${pidFile}'; exec sleep 30 ;; esac
exec /bin/rm "$@"
`,
        { mode: 0o755 },
      );
      expect(await prepare()).toMatchObject({ code: 0, stderr: "" });
      const pid = Number(await readFile(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
      expect(await names(releases)).toContain(".trash-0.1.20-1");
    });

    it("removes only its own abandoned work directories", async () => {
      await activate(active);
      const dead = String(deadPid);
      const abandoned = [
        join(installDir, `.work-${dead}-abcd1234`),
        `${installDir}.prepare-${dead}-abcd1234`,
      ];
      const others = [
        `${installDir}.prepare-${String(process.pid)}-abcd1234`,
        `${installDir}.prepare-${dead}-my-notes`,
        `${installDir}.prepare-backup`,
      ];
      await Promise.all([...abandoned, ...others].map((path) => mkdir(path)));
      expect(await prepare()).toMatchObject({ code: 0, stderr: "" });
      expect(abandoned.filter((path) => existsSync(path))).toEqual([]);
      expect(others.filter((path) => existsSync(path))).toEqual(others);
    });

    it.each(shells)(
      "ends a stalled download at once under %s",
      async (shell) => {
        await activate(active);
        const trash = join(releases, ".trash-0.1.20-1");
        await mkdir(trash);
        // Opening a pipe without a writer blocks curl until it is killed.
        const archive = join(server, `v${target}`, packageName(target));
        await rm(archive);
        await exec("mkfifo", [archive]);
        const child = spawn(shell, [installScript], {
          env: environment(prepareMode()),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = once(child, "close");
        let output = "";
        child.stdout.on("data", (data: Buffer) => {
          output += data.toString();
        });
        await eventually(async () => {
          expect(output).toContain("Downloading ohbaby");
          const [work] = await workDirectories();
          expect(existsSync(join(root, work, "SHA256SUMS"))).toBe(true);
          // The cleanup runs during the download.
          expect(existsSync(trash)).toBe(false);
        });
        child.kill("SIGTERM");
        // "close" also waits for curl, which inherited the output.
        expect(await exited).toEqual([143, null]);
        expect(existsSync(lock)).toBe(false);
        expect(await workDirectories()).toEqual([]);
        expect(await names(installDir)).toEqual([
          "current",
          "releases",
          "runtime",
        ]);
        expect(await names(releases)).toEqual([active]);
      },
    );
  });

  it("activates a prepared release without downloading it again", async () => {
    await activate(active);
    expect((await prepare()).code).toBe(0);
    await rm(server, { recursive: true });
    const result = await run({ OHBABY_NO_MODIFY_PATH: "1" });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain(
      `\nUpdated ohbaby from ${active} to ${target}.\n`,
    );
    expect(await npmLog()).toBe("");
    expect(await currentVersion()).toBe(target);
    expect(await names(releases)).toEqual([active, target]);
  });
});
