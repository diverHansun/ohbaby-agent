import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const installer = resolve("packages/ohbaby-cli/install.ps1");
const initialVersion = "0.0.0-install.1";
const nextVersion = "0.0.0-install.2";
const thirdVersion = "0.0.0-install.3";
const brokenVersion = "0.0.0-install.4";

// Windows PowerShell wraps errors and warnings at the console width.
const compact = (text: unknown): string => String(text).replace(/\s+/gu, "");
const refusal = (attempt: Promise<unknown>): Promise<string> =>
  attempt.then(() => "", compact);

it("keeps the PowerShell installer and embedded launcher compatible with Windows PowerShell 5.1", async () => {
  const bytes = await readFile(installer);
  expect(bytes.every((byte) => byte < 128)).toBe(true);
  expect(bytes.toString()).toContain("rem ohbaby-launcher 1");
  // The app looks for this line before it asks the script to prepare a release.
  expect(bytes.toString()).toMatch(/^# ohbaby-prepare-v1\r?\n/u);
});

it.runIf(process.platform === "win32")(
  "checks downloads, stages upgrades, and preserves a usable launcher on Windows",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-windows-install-"));
    const nodeVersion = process.versions.node;
    const bundle = ["node-v", nodeVersion, "-win-", process.arch].join("");
    const archive = bundle + ".zip";
    const runtimeFixture = join(root, bundle);
    const npmDir = join(runtimeFixture, "node_modules", "npm", "bin");
    const script = join(root, "install.ps1");
    const strictScript = join(root, "install-strict.ps1");
    const installDir = join(root, "ohbaby's 安 装");
    const configHome = join(root, "home");
    const current = join(installDir, "current");
    const releases = join(installDir, "releases");
    const lock = installDir + ".lock";
    const launcher = join(installDir, "bin", "ohbaby.cmd");
    const env = {
      ...process.env,
      OHBABY_HOME: configHome,
      OHBABY_DB_PATH: join(root, "ohbaby.db"),
      OHBABY_STORAGE_ROOT: join(root, "storage"),
      OHBABY_LOG_DIR: join(root, "logs"),
      OHBABY_NO_UPDATE_CHECK: "1",
      OHBABY_INSTALL_DIR: installDir,
      OHBABY_NON_INTERACTIVE: "1",
      OHBABY_NO_MODIFY_PATH: "1",
      OHBABY_INSTALL_VERSION: "",
      OHBABY_TEST_LAUNCHER: launcher,
      OHBABY_TEST_VERDICT: "notice",
      OHBABY_TEST_INSTALL_SCRIPT: script,
      USERPROFILE: root,
    };
    let archiveBytes: Buffer;
    let checksums: string;
    let brokenDownload = true;
    const mirrorRequests: string[] = [];
    const mirror = createServer((request, response) => {
      const base = "/v" + nodeVersion + "/";
      mirrorRequests.push(request.url ?? "<missing URL>");
      if (request.url === base + archive) {
        response.end(brokenDownload ? "corrupt archive" : archiveBytes);
        return;
      }
      if (request.url === base + "SHASUMS256.txt") {
        response.end(checksums);
        return;
      }
      response.writeHead(404).end();
    });

    try {
      await mkdir(npmDir, { recursive: true });
      // Use the runner's Node executable and a local npm fixture. The production
      // installer still validates the archive and verifies both versions itself.
      await copyFile(process.execPath, join(runtimeFixture, "node.exe"));
      await writeFile(
        join(npmDir, "npm-cli.js"),
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const assert = require('node:assert/strict');",
          "const args = process.argv.slice(2);",
          "let version = args.find(arg => arg.startsWith('ohbaby-cli@')).split('@')[1];",
          "if (version === 'latest') version = " +
            JSON.stringify(initialVersion) +
            ";",
          "if (args[0] === 'view') { console.log(version); process.exit(0); }",
          "assert.equal(args[0], 'install');",
          "assert.ok(args.includes('--ignore-scripts'));",
          "assert.ok(args.includes('--omit=dev'));",
          "const prefix = args[args.indexOf('--prefix') + 1];",
          "const cli = path.join(prefix, 'node_modules', 'ohbaby-cli', 'dist');",
          "fs.mkdirSync(cli, { recursive: true });",
          "const bin = version === " +
            JSON.stringify(brokenVersion) +
            " ? 'process.exit(2);' : 'console.log(' + JSON.stringify(version) + ');';",
          "fs.writeFileSync(path.join(cli, 'bin.js'), bin);",
          // The first version stands for releases without a checker.
          "if (version !== " + JSON.stringify(initialVersion) + ") {",
          "  fs.writeFileSync(path.join(cli, 'daemon-check.js'),",
          "    'const answer = process.env.OHBABY_TEST_VERDICT;' +",
          "    'console.log(answer); process.exitCode = Number(answer === `blocked`);');",
          "}",
          "const report = process.env.OHBABY_TEST_NEW_REPORT;",
          "if (report) fs.writeFileSync(path.join(process.env.OHBABY_HOME, 'server', 'daemon-shutdown.json'), report);",
        ].join("\n"),
      );
      await exec("tar.exe", ["-a", "-cf", archive, bundle], { cwd: root });
      archiveBytes = await readFile(join(root, archive));
      checksums =
        createHash("sha256").update(archiveBytes).digest("hex") +
        "  " +
        archive +
        "\n";
      const source = await readFile(installer, "utf8");
      await writeFile(
        script,
        source.replace(
          /\$nodeVersion = '\d+\.\d+\.\d+'/,
          "$nodeVersion = '" + nodeVersion + "'",
        ),
      );
      await writeFile(
        strictScript,
        [
          "Set-StrictMode -Version Latest",
          "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
          'function ohbaby { throw "The existing command must not run" }',
          "& $env:OHBABY_TEST_INSTALL_SCRIPT",
        ].join("\n"),
      );
      await new Promise<void>((started) =>
        mirror.listen(0, "127.0.0.1", started),
      );
      Object.assign(env, {
        OHBABY_NODE_MIRROR:
          "http://127.0.0.1:" + (mirror.address() as AddressInfo).port,
      });

      const install = async (
        version = "",
        environment: NodeJS.ProcessEnv = {},
        entryPoint = script,
      ) => {
        const firstRequest = mirrorRequests.length;
        const startedAt = Date.now();
        try {
          return await exec(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              entryPoint,
            ],
            {
              env: { ...env, OHBABY_INSTALL_VERSION: version, ...environment },
              timeout: 90_000,
              windowsHide: true,
            },
          );
        } catch (error) {
          if (error instanceof Error && "killed" in error && error.killed) {
            const requests = mirrorRequests.slice(firstRequest).join(", ");
            const stderr =
              "stderr" in error && typeof error.stderr === "string"
                ? error.stderr.trim()
                : "";
            throw new Error(
              "PowerShell installer timed out for " +
                (version || "latest") +
                " after " +
                (Date.now() - startedAt) +
                " ms. Loopback mirror received: " +
                (requests || "no requests") +
                ". Stderr: " +
                (stderr || "<empty>"),
              { cause: error },
            );
          }
          throw error;
        }
      };
      const installedVersion = async () =>
        (
          await exec(
            "cmd.exe",
            [
              "/d",
              "/v:off",
              "/c",
              'chcp 936 >nul && "%OHBABY_TEST_LAUNCHER%" --version',
            ],
            { env, windowsVerbatimArguments: true },
          )
        ).stdout.trim();

      await expect(
        install(initialVersion, { OHBABY_INSTALL_DIR: "relative" }),
      ).rejects.toThrow(/must be an absolute directory path/);
      await expect(
        install(initialVersion, { OHBABY_INSTALL_DIR: root }),
      ).rejects.toThrow(/Choose a separate installation directory/);
      const realHome = await realpath(root);
      if (realHome.toLowerCase() !== root.toLowerCase()) {
        await expect(
          install(initialVersion, { OHBABY_INSTALL_DIR: realHome }),
        ).rejects.toThrow(/Choose a separate installation directory/);
      }
      await expect(install()).rejects.toThrow(/SHA-256 verification failed/);
      await expect(access(current)).rejects.toThrow();
      await expect(access(lock)).rejects.toThrow();
      brokenDownload = false;
      const fresh = await install("", {}, strictScript);
      const stdout = fresh.stdout.replace(/\r\n/gu, "\n");
      // The installer expands short Windows paths before printing the summary.
      const realLauncher = await realpath(launcher);
      const platform = "win-" + process.arch;
      const stages = [
        "[1/4] Checking the current installation\n",
        `[2/4] Downloading Node.js ${nodeVersion} for ${platform}\n`,
        `      Node.js ${nodeVersion}  `,
        " MB  verified\n",
        `[3/4] Installing ohbaby ${initialVersion}\n`,
        `[4/4] Activating ohbaby ${initialVersion}\n`,
        `\nInstalled ohbaby ${initialVersion}.\n`,
        // The install path is not ASCII, and redirected Windows PowerShell
        // output uses the console code page, so match around the paths.
        "  Launcher  ",
        "\\bin\\ohbaby.cmd\n",
        "  PATH      Not changed. Add ",
        " to PATH, or run the launcher directly.\n",
        `  Start     & '${realLauncher.replaceAll("'", "''")}'\n`,
      ];
      let offset = 0;
      for (const part of stages) {
        const at = stdout.indexOf(part, offset);
        expect(
          at,
          `${JSON.stringify(part)} in:\n${stdout}`,
        ).toBeGreaterThanOrEqual(0);
        offset = at + part.length;
      }
      // Redirected streams get neither colour nor progress.
      expect(stdout).not.toMatch(/[\x1b\r]/u);
      expect(fresh.stderr).not.toMatch(/[\x1b\r%]/u);
      for (const removed of [
        "Installed ohbaby " + initialVersion + " at",
        "Reopen other terminals",
      ]) {
        expect(stdout).not.toContain(removed);
      }
      expect(await readFile(current, "utf8")).toBe(initialVersion + "\r\n");
      expect(
        await readFile(join(releases, initialVersion, "node-version"), "utf8"),
      ).toBe(nodeVersion + "\r\n");
      expect(await installedVersion()).toBe(initialVersion);
      const launcherStamp = (await stat(launcher)).mtimeMs;
      const releaseStamp = (await stat(join(releases, initialVersion))).mtimeMs;
      const rerun = (await install()).stdout.replace(/\r\n/gu, "\n");
      expect(rerun).toContain(
        `[2/4] Node.js ${nodeVersion} is already present\n`,
      );
      expect(rerun).toContain(
        `[3/4] ohbaby ${initialVersion} is already installed\n`,
      );
      expect(rerun).toContain(
        `\nohbaby ${initialVersion} is already installed.\n`,
      );
      expect(rerun).not.toContain("verified");
      expect((await stat(launcher)).mtimeMs).toBe(launcherStamp);
      expect((await stat(join(releases, initialVersion))).mtimeMs).toBe(
        releaseStamp,
      );

      const linked = join(root, "linked install");
      await symlink(installDir, linked, "junction");
      await expect(
        install(nextVersion, { OHBABY_INSTALL_DIR: linked }),
      ).rejects.toThrow(/junction or symbolic link/);
      await expect(access(linked + ".lock")).rejects.toThrow();

      await mkdir(join(configHome, "server"), { recursive: true });
      const daemonPid = join(configHome, "server", "daemon.pid");
      await writeFile(
        daemonPid,
        JSON.stringify(
          { pid: process.pid, startedAt: Date.now(), token: "test" },
          null,
          2,
        ),
      );
      await expect(install(nextVersion)).rejects.toThrow(/Daemon PID/);
      await rm(daemonPid);
      const daemonState = join(configHome, "server", "daemon-state.json");
      const daemonReport = join(configHome, "server", "daemon-shutdown.json");
      const deadPid = 2147483647;
      const writeDaemonState = (
        status: string,
        pid: number,
        fields: object = {},
      ): Promise<void> =>
        writeFile(
          daemonState,
          JSON.stringify(
            {
              status,
              pid,
              pidToken: "test",
              updatedAt: Date.now(),
              ...fields,
            },
            null,
            2,
          ),
        );
      // Without a lock, the service may still be on its way out.
      for (const status of ["stopping", "stopped", "crashed"]) {
        await writeDaemonState(status, process.pid);
        await expect(install(nextVersion)).rejects.toThrow(/Daemon PID/);
      }
      await writeFile(daemonState, '{"authToken":"not-a-real-secret",');
      const damagedState = await refusal(install(nextVersion));
      expect(damagedState).toContain(compact("The file is not valid JSON."));
      expect(damagedState).not.toContain("not-a-real-secret");
      await writeDaemonState("stopped", deadPid);
      expect(
        await refusal(install(nextVersion, { OHBABY_TEST_VERDICT: "blocked" })),
      ).toContain(compact("Cannot verify the last ohbaby service"));
      await rm(join(releases, nextVersion), { recursive: true });
      expect(
        await refusal(install(nextVersion, { OHBABY_TEST_NEW_REPORT: "{}" })),
      ).toContain(compact("changed during the installation"));
      await rm(daemonReport);
      expect(await installedVersion()).toBe(initialVersion);
      await mkdir(lock);
      await writeFile(join(lock, "pid"), String(process.pid));
      await expect(install(nextVersion)).rejects.toThrow(/already running/);
      await writeFile(join(lock, "pid"), "2147483647\n");
      const updated = (await install(nextVersion)).stdout;
      expect(updated).toContain(
        `Updated ohbaby from ${initialVersion} to ${nextVersion}.`,
      );
      expect(compact(updated)).toContain(
        compact("did not confirm its cleanup"),
      );
      expect(await installedVersion()).toBe(nextVersion);
      await expect(access(lock)).rejects.toThrow();
      await expect(
        access(join(releases, initialVersion)),
      ).resolves.toBeUndefined();
      await expect(install(brokenVersion)).rejects.toThrow(
        /failed its version check/,
      );
      const partialRelease = join(releases, brokenVersion + ".partial");
      await expect(access(partialRelease)).resolves.toBeUndefined();
      expect(await installedVersion()).toBe(nextVersion);
      // Only the installed checker can tell that another process reused the PID.
      await writeDaemonState("stopped", process.pid, { startToken: "test:1" });
      await expect(
        install(thirdVersion, { OHBABY_TEST_VERDICT: "blocked" }),
      ).rejects.toThrow(/Daemon PID/);
      await install(thirdVersion);
      expect(await installedVersion()).toBe(thirdVersion);
      await expect(access(join(releases, initialVersion))).rejects.toThrow();
      await expect(access(partialRelease)).rejects.toThrow();
      await expect(
        access(join(releases, nextVersion)),
      ).resolves.toBeUndefined();

      const badPath = join(root, "cannot;add to PATH");
      await cp(join(installDir, "runtime"), join(badPath, "runtime"), {
        recursive: true,
      });
      // Neither this directory nor the target release has a checker here.
      await writeDaemonState("stopped", deadPid);
      await writeFile(daemonReport, '{"pid":');
      expect(
        await refusal(install(initialVersion, { OHBABY_INSTALL_DIR: badPath })),
      ).toContain(compact("Cannot verify the last ohbaby service"));
      await rm(daemonReport);
      const unclean = await install(initialVersion, {
        OHBABY_INSTALL_DIR: badPath,
      });
      expect(compact(unclean.stdout)).toContain(
        compact("did not confirm its cleanup"),
      );
      await expect(
        install(nextVersion, {
          OHBABY_INSTALL_DIR: badPath,
          OHBABY_NO_MODIFY_PATH: "0",
        }),
      ).rejects.toThrow(/switched to.*could not update the user PATH/s);
      expect(await readFile(join(badPath, "current"), "utf8")).toBe(
        nextVersion + "\r\n",
      );
      await expect(
        access(join(badPath, "releases", initialVersion)),
      ).resolves.toBeUndefined();
    } finally {
      mirror.closeAllConnections();
      await new Promise<void>((closed) => mirror.close(() => closed()));
      await rm(root, { recursive: true, force: true });
    }
  },
  180_000,
);

it.runIf(process.platform === "win32" && process.arch === "x64")(
  "installs packaged releases and prepares the next one while the current one stays in use",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-windows-prepare-"));
    const nodeVersion = process.versions.node;
    const nodeName = `node-v${nodeVersion}`;
    const nodeBundle = `${nodeName}-win-x64`;
    const script = join(root, "install.ps1");
    const strictScript = join(root, "install-strict.ps1");
    const installDir = join(root, "ohbaby's 安 装");
    const releases = join(installDir, "releases");
    const runtime = join(installDir, "runtime");
    const current = join(installDir, "current");
    const launcher = join(installDir, "bin", "ohbaby.cmd");
    const lock = installDir + ".lock";
    const configHome = join(root, "home");
    const sums = join(root, "sums from the app.txt");
    const files = new Map<string, Buffer | string>();
    const requests: string[] = [];
    let duringDownload: (() => Promise<void>) | undefined;
    const server = createServer((request, response) => {
      const url = request.url ?? "";
      requests.push(url);
      const hook = url.endsWith("-win32-x64.zip") ? duringDownload : undefined;
      void Promise.resolve(hook?.()).then(
        () => {
          const body = files.get(url);
          if (body === undefined) response.writeHead(404).end();
          else response.end(body);
        },
        () => response.destroy(),
      );
    });
    const sha256 = (bytes: Buffer): string =>
      createHash("sha256").update(bytes).digest("hex");
    const packageName = (version: string): string =>
      `ohbaby-cli-${version}-win32-x64.zip`;
    const releaseUrl = (version: string, name: string): string =>
      `/download/v${version}/${name}`;
    const writeRelease = async (
      directory: string,
      version: string,
    ): Promise<void> => {
      const dist = join(directory, "node_modules", "ohbaby-cli", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(
        join(dist, "bin.js"),
        `console.log(${JSON.stringify(version)});`,
      );
    };
    const addPackage = async (
      version: string,
      reported = version,
    ): Promise<string> => {
      const source = join(root, "package-" + version);
      const archive = join(root, packageName(version));
      await writeRelease(source, reported);
      await exec("tar.exe", ["-a", "-cf", archive, "node_modules"], {
        cwd: source,
      });
      const bytes = await readFile(archive);
      const list = `${"0".repeat(64)}  install.ps1\n${sha256(bytes)}  ${packageName(version)}\n`;
      files.set(releaseUrl(version, packageName(version)), bytes);
      files.set(releaseUrl(version, "SHA256SUMS"), list);
      return list;
    };

    try {
      const npmDir = join(root, nodeBundle, "node_modules", "npm", "bin");
      await mkdir(npmDir, { recursive: true });
      await copyFile(process.execPath, join(root, nodeBundle, "node.exe"));
      // Only resolving "latest" may use npm.
      await writeFile(
        join(npmDir, "npm-cli.js"),
        `if (process.argv[2] !== "view" || !process.argv.includes("ohbaby-cli@latest")) process.exit(3);
console.log("0.1.28");`,
      );
      await exec("tar.exe", ["-a", "-cf", nodeBundle + ".zip", nodeBundle], {
        cwd: root,
      });
      const nodeArchive = await readFile(join(root, nodeBundle + ".zip"));
      files.set(`/v${nodeVersion}/${nodeBundle}.zip`, nodeArchive);
      files.set(
        `/v${nodeVersion}/SHASUMS256.txt`,
        `${sha256(nodeArchive)}  ${nodeBundle}.zip\n`,
      );
      await addPackage("0.1.28");
      await addPackage("0.1.29");
      const nextList = await addPackage("0.1.30");
      await addPackage("0.1.31", "0.1.30");
      await writeFile(
        script,
        (await readFile(installer, "utf8")).replace(
          /\$nodeVersion = '\d+\.\d+\.\d+'/,
          `$nodeVersion = '${nodeVersion}'`,
        ),
      );
      await writeFile(
        strictScript,
        "Set-StrictMode -Version Latest\n& $env:OHBABY_TEST_INSTALL_SCRIPT\n",
      );
      await new Promise<void>((started) =>
        server.listen(0, "127.0.0.1", started),
      );
      const origin =
        "http://127.0.0.1:" + String((server.address() as AddressInfo).port);
      const env = {
        ...process.env,
        OHBABY_HOME: configHome,
        OHBABY_LOG_DIR: join(root, "logs"),
        OHBABY_INSTALL_DIR: installDir,
        OHBABY_NODE_MIRROR: origin,
        OHBABY_RELEASE_BASE_URL: origin + "/download",
        OHBABY_RELEASE_SUMS: "",
        OHBABY_PREPARE_ONLY: "",
        OHBABY_EXPECTED_CURRENT: "",
        OHBABY_NON_INTERACTIVE: "1",
        OHBABY_NO_MODIFY_PATH: "1",
        OHBABY_TEST_INSTALL_SCRIPT: script,
        OHBABY_TEST_LAUNCHER: launcher,
        USERPROFILE: root,
      };
      const install = (version: string, environment: NodeJS.ProcessEnv = {}) =>
        exec(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            strictScript,
          ],
          {
            env: { ...env, OHBABY_INSTALL_VERSION: version, ...environment },
            timeout: 90_000,
            windowsHide: true,
          },
        );
      const prepare = (version: string, environment: NodeJS.ProcessEnv = {}) =>
        install(version, {
          OHBABY_PREPARE_ONLY: "1",
          OHBABY_INSTALL_ARCH: "x64",
          OHBABY_EXPECTED_CURRENT: "0.1.28",
          ...environment,
        });
      const run = async (directory: string): Promise<string> =>
        (
          await exec(process.execPath, [
            join(directory, "node_modules", "ohbaby-cli", "dist", "bin.js"),
          ])
        ).stdout.trim();

      // npm resolves "latest", but the files come from the release.
      await install("");
      expect(await readFile(current, "utf8")).toBe("0.1.28\r\n");
      expect(await run(join(releases, "0.1.28"))).toBe("0.1.28");
      expect(requests).toContain(releaseUrl("0.1.28", packageName("0.1.28")));
      const launcherStamp = (await stat(launcher)).mtimeMs;

      // A running service, two older releases and leftovers.
      await mkdir(join(configHome, "server"), { recursive: true });
      const daemonPid = join(configHome, "server", "daemon.pid");
      await writeFile(
        daemonPid,
        JSON.stringify({ pid: process.pid, startedAt: 1, token: "test" }),
      );
      for (const [version, node] of [
        ["0.1.26", "1.0.0"],
        ["0.1.27", "2.0.0"],
      ]) {
        await writeRelease(join(releases, version), version);
        await writeFile(join(releases, version, "node-version"), node + "\r\n");
        await mkdir(join(runtime, "node-v" + node));
      }
      const abandoned = installDir + ".prepare-999999999-1d3t9ab4.xx5";
      const live =
        installDir + ".prepare-" + String(process.pid) + "-1d3t9ab4.xx5";
      const unrelated = installDir + ".prepare-999999999-backup";
      for (const path of [abandoned, live, unrelated]) await mkdir(path);
      const liveStaging = ".prepare-" + String(process.pid);
      await mkdir(join(releases, liveStaging));
      await mkdir(join(releases, ".prepare-999999999", "a"), {
        recursive: true,
      });
      await expect(install("0.1.29")).rejects.toThrow(/Daemon PID/);

      const prepared = await prepare("0.1.29");
      await expect(readdir(abandoned)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readdir(live)).toEqual([]);
      expect(await readdir(unrelated)).toEqual([]);
      expect(prepared.stdout).toContain("Prepared ohbaby 0.1.29.");
      expect(prepared.stdout).not.toMatch(/Activating|PATH|WARNING/u);
      expect((await readdir(releases)).sort()).toEqual(
        [liveStaging, "0.1.27", "0.1.28", "0.1.29"].sort(),
      );
      expect((await readdir(runtime)).sort()).toEqual(
        ["node-v2.0.0", nodeName].sort(),
      );
      expect((await readdir(join(releases, "0.1.29"))).sort()).toEqual([
        "node-version",
        "node_modules",
      ]);
      expect(
        await readFile(join(releases, "0.1.29", "node-version"), "utf8"),
      ).toBe(nodeVersion + "\r\n");
      const oldCommand = await exec(
        "cmd.exe",
        [
          "/d",
          "/v:off",
          "/c",
          'chcp 936 >nul && "%OHBABY_TEST_LAUNCHER%" --version',
        ],
        { env, windowsVerbatimArguments: true },
      );
      expect(oldCommand.stdout.trim()).toBe("0.1.28");

      // A good candidate is reused without a download. A damaged one is replaced.
      const downloads = requests.length;
      await prepare("0.1.29");
      expect(requests).toHaveLength(downloads);
      await rm(join(releases, "0.1.29", "node_modules"), { recursive: true });
      await prepare("0.1.29");
      expect(await run(join(releases, "0.1.29"))).toBe("0.1.29");

      const beforeRefusals = requests.length;
      const refused: [string, NodeJS.ProcessEnv, string][] = [
        ["0.1.30", { OHBABY_INSTALL_ARCH: "arm64" }, "different architecture"],
        ["0.1.30", { OHBABY_PREPARE_ONLY: "yes" }, "must be 1 or unset"],
        ["", {}, "to exact versions"],
        ["0.1.30", { OHBABY_EXPECTED_CURRENT: "" }, "to exact versions"],
        ["0.1.30", { OHBABY_EXPECTED_CURRENT: "0.1.27" }, "no longer ohbaby"],
        ["0.1.28", {}, "already the current version"],
        ["0.1.27", {}, "has no package"],
        [
          "0.1.30",
          { OHBABY_INSTALL_DIR: join(root, "missing") },
          "no longer ohbaby",
        ],
      ];
      for (const [version, environment, message] of refused) {
        expect(await refusal(prepare(version, environment))).toContain(
          compact(message),
        );
      }
      expect(requests).toHaveLength(beforeRefusals);

      // The app passes its own checksum list. Nothing falls back to npm.
      files.delete(releaseUrl("0.1.30", "SHA256SUMS"));
      expect(await refusal(prepare("0.1.30"))).toContain(
        compact("Could not download"),
      );
      const fromApp = { OHBABY_RELEASE_SUMS: sums };
      await writeFile(sums, nextList.split("\n")[0] + "\n");
      expect(await refusal(prepare("0.1.30", fromApp))).toContain(
        compact("exactly once"),
      );
      await writeFile(sums, `${"0".repeat(64)}  ${packageName("0.1.30")}\n`);
      expect(await refusal(prepare("0.1.30", fromApp))).toContain(
        compact("SHA-256 verification failed"),
      );
      await writeFile(sums, nextList);
      expect(await refusal(prepare("0.1.31"))).toContain(
        compact("failed its version check"),
      );

      // Another installation wins when it switches or takes the lock first.
      duringDownload = () => writeFile(current, "0.1.27\r\n");
      expect(await refusal(prepare("0.1.30", fromApp))).toContain(
        compact("no longer ohbaby 0.1.28"),
      );
      expect(await readFile(current, "utf8")).toBe("0.1.27\r\n");
      await writeFile(current, "0.1.28\r\n");
      duringDownload = async () => {
        await mkdir(lock);
        await writeFile(join(lock, "pid"), String(process.pid));
      };
      expect(await refusal(prepare("0.1.30", fromApp))).toContain(
        compact("already running"),
      );
      expect(await readFile(join(lock, "pid"), "utf8")).toBe(
        String(process.pid),
      );
      await rm(lock, { recursive: true });
      duringDownload = undefined;
      const afterFailures = await readdir(releases);
      expect(afterFailures).not.toContain("0.1.30");
      expect(afterFailures).not.toContain("0.1.31");
      expect(
        afterFailures.filter((name) => name.startsWith(".prepare-")),
      ).toEqual([liveStaging]);

      // The next target replaces a candidate that was never activated.
      await prepare("0.1.30", fromApp);
      expect((await readdir(releases)).sort()).toEqual(
        [liveStaging, "0.1.27", "0.1.28", "0.1.30"].sort(),
      );
      expect(await readFile(current, "utf8")).toBe("0.1.28\r\n");
      expect((await stat(launcher)).mtimeMs).toBe(launcherStamp);
      await expect(access(lock)).rejects.toThrow();

      // A full installation activates the prepared files.
      await rm(daemonPid);
      const beforeActivation = requests.length;
      await install("0.1.30");
      expect(requests).toHaveLength(beforeActivation);
      expect(await readFile(current, "utf8")).toBe("0.1.30\r\n");

      // The private Node.js can be missing too. This ASCII path extracts with tar.exe.
      const plainDir = join(root, "plain install");
      const plainRelease = join(plainDir, "releases", "0.1.28");
      await writeRelease(plainRelease, "0.1.28");
      await writeFile(join(plainRelease, "node-version"), "1.0.0\r\n");
      await writeFile(join(plainDir, "current"), "0.1.28\r\n");
      await prepare("0.1.29", { OHBABY_INSTALL_DIR: plainDir });
      expect(await readdir(join(plainDir, "runtime"))).toEqual([nodeName]);
      expect(await run(join(plainDir, "releases", "0.1.29"))).toBe("0.1.29");
      expect((await readdir(plainDir)).sort()).toEqual([
        "current",
        "releases",
        "runtime",
      ]);
      expect(await readFile(join(plainDir, "current"), "utf8")).toBe(
        "0.1.28\r\n",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((closed) => server.close(() => closed()));
      await rm(root, { recursive: true, force: true });
    }
  },
  300_000,
);
