"use strict";
const { finished } = require("node:stream/promises");
const { createPackageWithOptions } = require("@electron/asar");

// Files the system opens itself have to stay outside the archive: native
// libraries, rg, the remote executors, and node-pty with its helper and workers.
const FILES = "{*.node,*.dll,*.dylib,*.so,*.so.*,*.exe,rg,spawn-helper}";
const PACKAGES = "**/{ohbaby-exec,@lydell}";

// Packs <stage>/node_modules into <target> and <target>.unpacked.
async function archiveRuntime(stage, target) {
  const output = await createPackageWithOptions(stage, target, {
    pattern: "/node_modules/**/*",
    unpack: FILES,
    unpackDir: PACKAGES,
  });
  // The promise above resolves before the last bytes are written, and nothing
  // else would report a full disk.
  await finished(output);
}

module.exports = { archiveRuntime };
