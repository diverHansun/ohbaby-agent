"use strict";
const { finished } = require("node:stream/promises");
const { readdirSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { createPackageFromFiles } = require("@electron/asar");

// Files the system opens itself have to stay outside the archive: native
// libraries, rg, the remote executors, and node-pty with its helper and workers.
const FILES = "{*.node,*.dll,*.dylib,*.so,*.so.*,*.exe,rg,spawn-helper}";
const PACKAGES = "**/{ohbaby-exec,@lydell}";

// Packs <stage>/node_modules into <target> and <target>.unpacked.
async function archiveRuntime(stage, target) {
  // A checkout name such as "[ci]" must not become part of a glob.
  const modules = join(stage, "node_modules");
  const files = readdirSync(modules, { recursive: true }).map((name) =>
    join(modules, name),
  );
  rmSync(target + ".unpacked", { recursive: true, force: true });
  const output = await createPackageFromFiles(
    stage,
    target,
    [modules, ...files],
    {},
    {
      unpack: FILES,
      unpackDir: PACKAGES,
    },
  );
  // The promise above resolves before the last bytes are written, and nothing
  // else would report a full disk.
  await finished(output);
}

module.exports = { archiveRuntime };
