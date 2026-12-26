import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkFeed, checkRequirement } from "./check-desktop-package.mjs";
import { checkReleaseFiles } from "./check-desktop-release.mjs";

const require = createRequire(import.meta.url);
const config =
  require.resolve("../apps/ohbaby-desktop/electron-builder.config.cjs");
const fingerprint = "a1".repeat(20);
const version = "0.1.26";
const hash = (data, algorithm, encoding) =>
  createHash(algorithm).update(data).digest(encoding);

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), "ohbaby-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function candidate(t) {
  const dir = tmp(t);
  let sums = "";
  function put(name, data) {
    writeFileSync(join(dir, name), data);
    sums += hash(data, "sha256", "hex") + "  " + name + "\n";
  }
  for (const [name, suffixes] of [
    ["latest.yml", ["win-x64.exe"]],
    ["latest-mac.yml", ["mac-arm64.zip", "mac-arm64.dmg"]],
    ["latest-linux.yml", ["linux-amd64.deb"]],
    ["latest-linux-arm64.yml", ["linux-arm64.deb"]],
  ]) {
    const files = suffixes.map((suffix) => {
      const url = "ohbaby-" + version + "-" + suffix;
      put(url, suffix);
      if (!suffix.endsWith(".deb")) put(url + ".blockmap", "map");
      return {
        url,
        sha512: hash(suffix, "sha512", "base64"),
        size: suffix.length,
      };
    });
    put(
      name,
      JSON.stringify({
        version,
        files,
        path: files[0].url,
        sha512: files[0].sha512,
      }),
    );
  }
  writeFileSync(join(dir, "SHA256SUMS"), sums);
  return dir;
}

test("accepts the complete release and rejects missing manifests, installers and blockmaps", async (t) => {
  const dir = candidate(t);
  await checkReleaseFiles(dir, version);
  for (const name of [
    "latest-linux-arm64.yml",
    "ohbaby-0.1.26-mac-arm64.dmg",
    "ohbaby-0.1.26-win-x64.exe.blockmap",
    "SHA256SUMS",
  ]) {
    const incomplete = candidate(t);
    rmSync(join(incomplete, name));
    await assert.rejects(checkReleaseFiles(incomplete, version), {
      code: "ENOENT",
    });
  }
});

test("rejects mismatched versions, target URLs and checksums", async (t) => {
  await assert.rejects(checkReleaseFiles(candidate(t), "0.1.27"), /version/);
  const dir = candidate(t);
  const path = join(dir, "latest-linux.yml");
  const info = JSON.parse(readFileSync(path, "utf8"));
  info.files[0].url = "https://other.invalid/file.deb";
  writeFileSync(path, JSON.stringify(info));
  await assert.rejects(checkReleaseFiles(dir, version), /files/);
  const badInstaller = candidate(t);
  writeFileSync(join(badInstaller, "ohbaby-0.1.26-win-x64.exe"), "wrong");
  await assert.rejects(checkReleaseFiles(badInstaller, version), /sha512/);
  const badMap = candidate(t);
  writeFileSync(join(badMap, "ohbaby-0.1.26-mac-arm64.zip.blockmap"), "wrong");
  await assert.rejects(checkReleaseFiles(badMap, version), /sha256/);
});

test("production packages must use the official GitHub feed and DEB updater", (t) => {
  const dir = tmp(t);
  const feed = join(dir, "app-update.yml");
  writeFileSync(
    feed,
    "owner: diverHansun\nrepo: ohbaby-agent\nprovider: github\nupdaterCacheDirName: ohbaby-desktop-updater\n",
  );
  checkFeed(dir, "win32");
  assert.throws(() => checkFeed(dir, "linux"), /package-type/);
  writeFileSync(join(dir, "package-type"), "appimage");
  assert.throws(() => checkFeed(dir, "linux"), /deb/);
  writeFileSync(join(dir, "package-type"), "deb\n");
  checkFeed(dir, "linux");
  writeFileSync(feed, "provider: generic\nurl: http://localhost:4321/\n");
  assert.throws(() => checkFeed(dir, "darwin"), /app-update.yml/);
});

test("macOS designated requirement must pin the expected signing certificate", () => {
  checkRequirement(
    '# designated => identifier "ai.ohbaby.desktop" and anchor = H"' +
      fingerprint +
      '"',
    fingerprint.toUpperCase(),
  );
  assert.throws(
    () =>
      checkRequirement(
        '# designated => cdhash H"' + fingerprint + '"',
        fingerprint,
      ),
    /designated requirement/,
  );
  assert.throws(
    () => checkRequirement("designated => anchor apple", fingerprint),
    /designated requirement/,
  );
  assert.throws(() => checkRequirement("", ""), /OHBABY_MAC_CERT_SHA1/);
});

test("test feed is loopback-only, and configuring a certificate forces signing", () => {
  function build(env = {}) {
    const saved = process.env;
    try {
      process.env = env;
      delete require.cache[config];
      return require(config);
    } finally {
      process.env = saved;
      delete require.cache[config];
    }
  }
  assert.equal(build().publish.provider, "github");
  assert.equal(build().mac.identity, "-");
  const url = "http://127.0.0.1:4321/";
  const local = build({ OHBABY_DESKTOP_TEST_FEED: url });
  assert.deepEqual(local.publish, { provider: "generic", url });
  assert.notEqual(local.directories.output, build().directories.output);
  for (const invalid of [
    "https://other.invalid",
    "http://localhost@other.invalid",
    "file:///tmp/",
  ])
    assert.throws(
      () => build({ OHBABY_DESKTOP_TEST_FEED: invalid }),
      /loopback/,
    );
  assert.throws(() => build({ CSC_LINK: "missing" }), /OHBABY_MAC_CERT_SHA1/);
  const signed = build({ CSC_LINK: "test", OHBABY_MAC_CERT_SHA1: fingerprint });
  assert.equal(signed.mac.identity, fingerprint.toUpperCase());
  assert.equal(signed.mac.forceCodeSigning, true);
  assert.throws(() => build({ CSC_KEYCHAIN: "ci" }), /OHBABY_MAC_CERT_SHA1/);
  const ci = build({ CSC_KEYCHAIN: "ci", OHBABY_MAC_CERT_SHA1: fingerprint });
  assert.equal(ci.mac.identity, fingerprint.toUpperCase());
  assert.equal(ci.mac.forceCodeSigning, true);
});
