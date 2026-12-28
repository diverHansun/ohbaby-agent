"use strict";
// What one App hands to the next across an update. The new App reads it once,
// before it starts a service, and may then switch the CLI that was prepared.
const { randomUUID } = require("node:crypto");
const { constants } = require("node:fs");
const {
  access,
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} = require("node:fs/promises");
const { EOL } = require("node:os");
const { dirname, isAbsolute, join, relative } = require("node:path");
const semver = require("semver");

const pendingFile = (dir) => join(dir, "update-pending.json");

// Exactly what names a release directory. Never a path or a range.
const exact = (value) =>
  typeof value === "string" && semver.valid(value) === value;

async function readLine(path) {
  return (await readFile(path, "utf8")).replace(/\r?\n$/, "");
}

// Replaces the whole file in one step. `ready` decides at the last moment, with
// the new text already on disk, and leaves the old file alone if it says no.
async function replaceFile(path, text, ready = async () => true) {
  const temporary = `${path}.tmp.${randomUUID()}`;
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o600, flush: true });
    if (await ready()) await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function writePending(dir, { target, cli }) {
  return replaceFile(pendingFile(dir), JSON.stringify({ target, cli }));
}

function clearPending(dir) {
  return rm(pendingFile(dir), { force: true });
}

// Whether `file` is the launcher the install scripts wrote for `installDir`.
async function launcherMatches(file, installDir) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 16_384) return false;
    const lines = (await readFile(file, "utf8")).split(/\r?\n/);
    if (process.platform === "win32")
      // This launcher finds the installation from its own location.
      return (
        lines[1] === "rem ohbaby-launcher 1" &&
        lines[3] ===
          'for %%I in ("%~dp0..") do set "OHBABY_INSTALL_DIR=%%~fI"' &&
        relative(
          await realpath(join(dirname(file), "..")),
          await realpath(installDir),
        ) === ""
      );
    const octal = Array.from(
      Buffer.from(installDir),
      (byte) => "\\0" + byte.toString(8).padStart(3, "0"),
    ).join("");
    return (
      lines[1] === "# ohbaby-launcher 1" &&
      lines[2] === `OHBABY_INSTALL_DIR=$(printf '%b' '${octal}')`
    );
  } catch {
    return false;
  }
}

// Identifies the prepared directory itself. Another one that later takes the
// same name gets a different answer.
async function candidateId(installDir, target) {
  if (!exact(target)) throw new Error("Invalid release version.");
  const releases = join(installDir, "releases");
  const candidate = join(releases, target);
  const [parent, info] = await Promise.all(
    [releases, candidate].map((path) => lstat(path, { bigint: true })),
  );
  // Some Linux filesystems omit creation time. A metadata change there
  // invalidates the candidate too, which is safer than switching a replacement.
  const stamp = info.birthtimeNs > 0n ? info.birthtimeNs : info.ctimeNs;
  if (
    !parent.isDirectory() ||
    !info.isDirectory() ||
    info.ino <= 0n ||
    stamp <= 0n
  )
    throw new Error("Cannot identify the prepared release.");
  return [info.dev, info.ino, stamp].join(":");
}

// The files a launcher needs once `current` names this release.
async function assertRunnable(installDir, version) {
  const release = join(installDir, "releases", version);
  const node = await readLine(join(release, "node-version"));
  if (!exact(node)) throw new Error("Invalid Node version.");
  const runtime = join(installDir, "runtime", "node-v" + node);
  const executable = join(
    runtime,
    process.platform === "win32" ? "node.exe" : "bin/node",
  );
  const entry = join(release, "node_modules/ohbaby-cli/dist/bin.js");
  if (!(await lstat(executable)).isFile() || !(await lstat(entry)).isFile())
    throw new Error("Invalid CLI installation.");
  await access(executable, constants.X_OK);
  await access(entry, constants.R_OK);
}

// Rejects or returns without a change unless everything is as it was when the
// previous App stopped the service. Nothing here may be cut short by a timeout:
// the caller starts a service next, and `current` must not change after that.
async function switchCli(target, cli, { home, inspect, lock, signal }) {
  const { version, file, installDir } = cli;
  if (
    !exact(version) ||
    !semver.gt(target, version) ||
    ![installDir, file, cli.home].every(
      (p) => typeof p === "string" && isAbsolute(p),
    ) ||
    !["arm64", "x64"].includes(cli.arch) ||
    typeof cli.candidateId !== "string" ||
    !cli.candidateId ||
    typeof cli.fingerprint !== "string" ||
    !cli.fingerprint ||
    signal.aborted
  )
    return;
  const release = await lock(installDir);
  try {
    if (
      relative(await realpath(installDir), installDir) !== "" ||
      relative(await realpath(home()), cli.home) !== "" ||
      !(await launcherMatches(file, installDir)) ||
      (await candidateId(installDir, target)) !== cli.candidateId
    )
      return;
    await assertRunnable(installDir, target);
    const current = join(installDir, "current");
    // cmd.exe reads this file too, so end the line like the install scripts do.
    await replaceFile(current, target + EOL, async () => {
      // The lock does not keep other programs from starting a service.
      const { kind, fingerprint } = await inspect();
      return (
        kind === "clear" &&
        fingerprint === cli.fingerprint &&
        (await lstat(current)).isFile() &&
        (await readLine(current)) === version &&
        !signal.aborted
      );
    });
  } finally {
    await release();
  }
}

// Handles the previous update once, before any service starts. Resolves to
// "retry" if this App is still older than the update's target. Never rejects:
// whichever CLI version is active then shows on the About page.
async function consumePending(dir, current, deps) {
  const claimed = pendingFile(dir) + ".claimed";
  let record;
  try {
    // Only the launch that moves the record away may act on it. A crash after
    // this leaves a file that nobody reads.
    await rename(pendingFile(dir), claimed);
  } catch {
    // Do not remove the file claimed by another launch.
    return;
  }
  try {
    record = JSON.parse(await readFile(claimed, "utf8"));
  } catch {
    /* A damaged record grants no permission. */
  }
  await rm(claimed, { force: true }).catch(() => undefined);
  const target = record?.target;
  if (!exact(target)) return undefined;
  if (semver.lt(current, target)) return "retry";
  // Up to 0.1.27, `cli` was the result of an earlier installation.
  if (target === current && record.cli && typeof record.cli === "object")
    await switchCli(target, record.cli, deps).catch(() => undefined);
  return undefined;
}

module.exports = {
  writePending,
  clearPending,
  consumePending,
  launcherMatches,
  candidateId,
};
