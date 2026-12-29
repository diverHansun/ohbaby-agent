// Run on macOS against a directory downloaded from the draft release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import product from "../package.json" with { type: "json" };
import { checkFeed, checkMacSignature } from "./check-desktop-package.mjs";
import { cliArchiveName, cliPlatforms } from "./pack-cli-release.mjs";

const desktop = createRequire(
  new URL("../apps/ohbaby-desktop/package.json", import.meta.url),
);
const yaml = desktop("js-yaml");
const targets = {
  "latest-mac.yml": ["mac-arm64.zip", "mac-arm64.dmg"],
  "latest.yml": ["win-x64.exe"],
  "latest-linux.yml": ["linux-amd64.deb"],
  "latest-linux-arm64.yml": ["linux-arm64.deb"],
};

// Both installers must be able to prepare a release without activating it, and
// must run that release on the same Node.js version.
const installers = {
  "install.sh": /^\s*NODE_VERSION=(\d+\.\d+\.\d+)$/m,
  "install.ps1": /^\s*\$nodeVersion = '(\d+\.\d+\.\d+)'$/m,
};

function checkInstallers(dir) {
  const [unix, windows] = Object.entries(installers).map(([name, pattern]) => {
    const text = readFileSync(join(dir, name), "utf8");
    assert.match(text, /^# ohbaby-prepare-v1$/m, name + " prepare marker");
    const node = pattern.exec(text)?.[1];
    assert(node, name + " Node.js version");
    return node;
  });
  assert.equal(unix, windows, "Installers use different Node.js versions");
}

async function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest(encoding);
}

export async function checkReleaseFiles(dir, version = product.version) {
  checkInstallers(dir);
  const expected = new Set([
    ...Object.keys(targets),
    ...Object.keys(installers),
    ...cliPlatforms.map((platform) => cliArchiveName(version, platform)),
  ]);
  for (const [name, suffixes] of Object.entries(targets)) {
    const info = yaml.load(readFileSync(join(dir, name), "utf8"));
    assert.equal(info.version, version, name + " version");
    const files = suffixes.map((suffix) => `ohbaby-agent-${version}-${suffix}`);
    assert.deepEqual(
      info.files.map((entry) => entry.url),
      files,
      name + " files",
    );
    assert.equal(info.path, files[0], name + " path");
    assert.equal(info.sha512, info.files[0].sha512, name + " sha512");
    for (const { url, sha512, size } of info.files) {
      const file = join(dir, url);
      assert.equal(
        await digest(file, "sha512", "base64"),
        sha512,
        url + " sha512",
      );
      if (size !== undefined)
        assert.equal(statSync(file).size, size, url + " size");
      expected.add(url);
      if (!url.endsWith(".deb")) expected.add(url + ".blockmap");
    }
  }

  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8")
    .trimEnd()
    .split(/\r?\n/);
  for (const line of sums) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    assert(match, "Malformed SHA256SUMS entry");
    const [, hash, name] = match;
    assert(
      expected.delete(name),
      "Unexpected or duplicate file in SHA256SUMS: " + name,
    );
    const path = join(dir, name);
    assert(statSync(path).size > 0, "Empty asset: " + name);
    assert.equal(await digest(path, "sha256", "hex"), hash, name + " sha256");
  }
  assert.equal(
    expected.size,
    0,
    "Missing from SHA256SUMS: " + [...expected].join(", "),
  );
}

function checkMacArchive(dir) {
  assert.equal(
    process.platform,
    "darwin",
    "Verify the release signature on macOS",
  );
  const temp = mkdtempSync(join(tmpdir(), "ohbaby-release-"));
  try {
    const zip = join(dir, `ohbaby-agent-${product.version}-mac-arm64.zip`);
    execFileSync("ditto", ["-x", "-k", zip, temp]);
    const app = join(temp, "ohbaby-agent.app");
    checkMacSignature(app);
    const resources = join(app, "Contents/Resources");
    checkFeed(resources, "darwin");
    const metadata = desktop("@electron/asar").extractFile(
      join(resources, "app.asar"),
      "package.json",
    );
    assert.equal(JSON.parse(metadata.toString()).version, product.version);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert(
    process.argv[2],
    "Usage: node scripts/check-desktop-release.mjs <draft-assets>",
  );
  const dir = resolve(process.argv[2]);
  await checkReleaseFiles(dir);
  checkMacArchive(dir);
  console.log("PASS desktop release", product.version);
}
