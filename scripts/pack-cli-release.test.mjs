import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  checkCliArchive,
  cliArchiveName,
  cliPlatforms,
  packCli,
} from "./pack-cli-release.mjs";

const version = "0.1.28";
const native = process.platform + "-" + process.arch;
// Development machines may be outside the published platforms.
const options = { skip: !cliPlatforms.includes(native) && native };

function stage(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ohbaby 打包-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({
    "ohbaby-cli/package.json": '{"type":"module"}',
    "ohbaby-cli/dist/bin.js":
      "if (process.argv[2] === '--version') console.log('0.1.28');\n" +
      "else if (process.argv[2] === '--install-info') console.log(JSON.stringify({version:'0.1.28',arch:process.arch}));\n" +
      "else { await import('agent'); console.log('ohbaby serve'); }\n",
    "ohbaby-cli/dist/web/index.html": "",
    "agent/package.json": '{"type":"module","exports":"./index.js"}',
    "agent/index.js": "",
    ...files,
  })) {
    const path = join(dir, "node_modules", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return { modules: join(dir, "node_modules"), out: join(dir, "out") };
}

test("names one archive for each supported platform", () => {
  assert.deepEqual(
    cliPlatforms.map((platform) => cliArchiveName(version, platform)),
    [
      "ohbaby-cli-0.1.28-darwin-arm64.tar.gz",
      "ohbaby-cli-0.1.28-linux-arm64.tar.gz",
      "ohbaby-cli-0.1.28-linux-x64.tar.gz",
      "ohbaby-cli-0.1.28-win32-x64.zip",
    ],
  );
  for (const platform of ["darwin-x64", "win32-arm64", "toString"])
    assert.throws(() => cliArchiveName(version, platform), /Unsupported/);
});

test("keeps staged files and executables", options, (t) => {
  const { modules, out } = stage(t, {
    "agent/bin/tool": "#!/bin/sh\n",
    "lodash.map/index.js": "",
    ".hidden/file": "",
  });
  chmodSync(join(modules, "agent/bin/tool"), 0o755);
  const archive = packCli(modules, out, version);
  assert.equal(archive, join(out, cliArchiveName(version, native)));
  checkCliArchive(archive, version);

  const to = join(out, "unpacked");
  mkdirSync(to);
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot, "System32", "tar.exe")
      : "tar";
  execFileSync(tar, ["-xf", archive, "-C", to]);
  const has = (name) => existsSync(join(to, "node_modules", name));
  assert(has("lodash.map/index.js") && has(".hidden/file"));
  if (process.platform !== "win32")
    assert(statSync(join(to, "node_modules/agent/bin/tool")).mode & 0o100);
});

test("rejects a wrong version and missing modules", options, (t) => {
  const { modules, out } = stage(t);
  assert.throws(() =>
    checkCliArchive(packCli(modules, out, "0.1.29"), "0.1.29"),
  );
  // --version still works here. Only loading the agent finds the gap.
  rmSync(join(modules, "agent/index.js"));
  assert.throws(
    () => checkCliArchive(packCli(modules, out, version), version),
    /ERR_MODULE_NOT_FOUND/,
  );
});

test("rejects an archive without the Web UI", options, (t) => {
  const { modules, out } = stage(t);
  rmSync(join(modules, "ohbaby-cli/dist/web/index.html"));
  assert.throws(
    () => checkCliArchive(packCli(modules, out, version), version),
    /no dist\/web\/index\.html/,
  );
});
