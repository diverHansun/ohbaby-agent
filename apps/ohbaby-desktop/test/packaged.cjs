"use strict";
// Run this test with the installed app's backend executable.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, dirname, join } = require("node:path");
const { startRuntime } = require("../src/runtime.cjs");

async function test() {
  if (process.platform !== "linux")
    assert(
      process.versions.electron,
      "Use ELECTRON_RUN_AS_NODE=1 and the packaged executable",
    );
  const resources = resolve(
    dirname(process.execPath),
    process.platform === "darwin"
      ? "../Resources"
      : process.platform === "linux"
        ? ".."
        : "resources",
  );
  if (process.platform === "linux")
    assert.equal(process.execPath, join(resources, "runtime", "node"));
  const modules = join(resources, "runtime", "node_modules");
  const cliDir = join(modules, "ohbaby-cli");
  const fromAgent = createRequire(join(modules, "ohbaby-agent/package.json"));
  const fromServer = createRequire(join(modules, "ohbaby-server/package.json"));
  for (const name of [
    "sharp",
    "@vscode/ripgrep",
    "@napi-rs/keyring",
    "koffi",
    "ohbaby-exec/package.json",
  ]) {
    assert(
      fromAgent.resolve(name).startsWith(modules + require("node:path").sep),
      name,
    );
  }
  assert(fromServer.resolve("@lydell/node-pty").startsWith(modules));
  fromServer("@lydell/node-pty");
  fromAgent("koffi");
  assert.equal(typeof fromAgent("@napi-rs/keyring").AsyncEntry, "function");
  const image = await fromAgent("sharp")(join(resources, "lychee-logo.png"))
    .png()
    .toBuffer();
  assert(image.length);
  const { rgPath } = fromAgent("@vscode/ripgrep");
  execFileSync(rgPath, ["--version"]);
  const temp = mkdtempSync(join(tmpdir(), "ohbaby-packaged-"));
  Object.assign(process.env, {
    OHBABY_HOME: join(temp, "home"),
    OHBABY_DB_PATH: join(temp, "db", "test.db"),
    OHBABY_STORAGE_ROOT: join(temp, "storage"),
    OHBABY_LOG_DIR: join(temp, "logs"),
  });
  try {
    const runtime = await startRuntime({ app: { isPackaged: true }, cliDir });
    try {
      await runtime.assertTrusted();
      assert.equal((await fetch(runtime.origin)).status, 403);
    } finally {
      assert.equal((await runtime.stopForUpdate()).status, "stopped");
    }
    console.log(
      "PASS packaged runtime",
      process.platform,
      process.arch,
      fromAgent("ohbaby-exec/package.json").version,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
test().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
