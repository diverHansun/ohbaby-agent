"use strict";
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const asar = require("@electron/asar");
const { archiveRuntime } = require("../scripts/archive-runtime.cjs");

const packed = [
  "ohbaby-cli/dist/bin.js",
  "ohbaby-cli/dist/web/index.html",
  "ohbaby-agent/dist/assets/tree-sitter-bash.wasm",
  "@vscode/ripgrep/lib/index.js",
  // A name that only resembles an unpacked package.
  "ohbaby-exec-docs/index.js",
];
const outside = [
  "@vscode/ripgrep-darwin-arm64/bin/rg",
  "@vscode/ripgrep-win32-x64/bin/rg.exe",
  "@img/sharp-darwin-arm64/lib/sharp-darwin-arm64.node",
  "@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.dylib",
  "@img/sharp-win32-x64/lib/libvips-42.dll",
  "@lydell/node-pty/index.js",
  "@lydell/node-pty-darwin-arm64/prebuilds/darwin-arm64/spawn-helper",
  "@lydell/node-pty-win32-x64/lib/worker/conoutSocketWorker.js",
  "ohbaby-exec/package.json",
  "ohbaby-exec/bin/manifest.json",
  "ohbaby-exec/bin/linux-x64/ohbaby-exec",
];

test("the archive keeps every file the system opens itself outside", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ohbaby [ci] archive 中文 "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = join(root, "stage");
  for (const name of [...packed, ...outside]) {
    const file = join(stage, "node_modules", name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, name);
    if (/(?:rg|spawn-helper|ohbaby-exec)$/.test(name)) await chmod(file, 0o755);
  }
  // Build inputs beside node_modules do not belong in the app.
  await writeFile(join(stage, "pnpm-lock.yaml"), "lock");

  const target = join(root, "runtime.asar");
  await mkdir(target + ".unpacked");
  const stale = join(target + ".unpacked", "obsolete");
  await writeFile(stale, "old");
  await archiveRuntime(stage, target);
  assert.equal(existsSync(stale), false);

  const real = (name) => join(target + ".unpacked", "node_modules", name);
  assert.equal(existsSync(join(target + ".unpacked", "pnpm-lock.yaml")), false);
  assert.throws(() => asar.statFile(target, "pnpm-lock.yaml"));
  for (const name of packed) {
    const path = join("node_modules", name);
    // Reading the last entry too proves that the archive was fully written.
    assert.equal(asar.extractFile(target, path).toString(), name);
    assert.equal(existsSync(real(name)), false, name);
  }
  for (const name of outside) {
    assert.equal(
      asar.statFile(target, join("node_modules", name)).unpacked,
      true,
      name,
    );
    assert.equal(await readFile(real(name), "utf8"), name);
  }
  if (process.platform !== "win32")
    for (const name of [outside[0], outside[6], outside.at(-1)])
      assert.ok((await stat(real(name))).mode & 0o100, name);
});

test("a failed archive write is reported", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ohbaby-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "stage/node_modules/a"), { recursive: true });
  await writeFile(join(root, "stage/node_modules/a/index.js"), "");
  await mkdir(join(root, "runtime.asar"));
  await assert.rejects(
    archiveRuntime(join(root, "stage"), join(root, "runtime.asar")),
    { code: "EISDIR" },
  );
});
