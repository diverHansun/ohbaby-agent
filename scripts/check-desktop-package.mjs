import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const desktop = createRequire(
  new URL("../apps/ohbaby-desktop/package.json", import.meta.url),
);
const asar = desktop("@electron/asar");
const yaml = desktop("js-yaml");
const manifest = desktop("./package.json");

export function checkFeed(resources, platform) {
  const config = yaml.load(
    readFileSync(join(resources, "app-update.yml"), "utf8"),
  );
  // Reject alternate hosts and test feeds, even with the right repository name.
  assert.deepEqual(
    config,
    {
      owner: "diverHansun",
      repo: "ohbaby-agent",
      provider: "github",
      updaterCacheDirName: "ohbaby-desktop-updater",
    },
    "Unexpected app-update.yml",
  );
  if (platform === "linux")
    assert.equal(
      readFileSync(join(resources, "package-type"), "utf8").trim(),
      "deb",
    );
}

// CI runs this against our own build. Extract outside the checkout so resolution
// cannot fall back to the workspace's node_modules.
export function checkBundledDependencies(resources) {
  const unpacked = realpathSync(mkdtempSync(join(tmpdir(), "ohbaby-updater-")));
  try {
    asar.extractAll(join(resources, "app.asar"), unpacked);
    const fromApp = createRequire(join(unpacked, "package.json"));
    assert.equal(fromApp("./package.json").version, manifest.version);
    for (const name of Object.keys(manifest.dependencies)) {
      assert(fromApp.resolve(name).startsWith(unpacked + sep), name);
      fromApp(name);
    }
    assert.equal(
      fromApp("electron-updater/package.json").version,
      manifest.dependencies["electron-updater"],
    );
    assert.equal(typeof fromApp("electron-updater").AppUpdater, "function");
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}

export function checkRequirement(output, fingerprint) {
  assert.match(
    fingerprint ?? "",
    /^[a-f0-9]{40}$/i,
    "Set OHBABY_MAC_CERT_SHA1 to the signing certificate fingerprint",
  );
  // codesign prefixes a synthesized designated requirement with "# ".
  const requirement = output
    .split(/\r?\n/)
    .find((line) => /^(?:# )?designated =>/.test(line));
  assert(
    requirement &&
      !requirement.includes("cdhash ") &&
      requirement
        .toUpperCase()
        .includes('H"' + fingerprint.toUpperCase() + '"'),
    "Unexpected macOS designated requirement",
  );
}

export function checkMacSignature(app) {
  const fingerprint = process.env.OHBABY_MAC_CERT_SHA1;
  const result = spawnSync("codesign", ["-d", "-r-", app], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  checkRequirement(result.stdout + "\n" + result.stderr, fingerprint);
  execFileSync("codesign", [
    "--verify",
    "--strict",
    '-R=certificate leaf = H"' + fingerprint + '"',
    app,
  ]);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert(
    process.argv[2],
    "Usage: node scripts/check-desktop-package.mjs <resources>",
  );
  const resources = resolve(process.argv[2]);
  checkFeed(resources, process.platform);
  checkBundledDependencies(resources);
  if (process.platform === "darwin" && process.env.OHBABY_MAC_CERT_SHA1)
    checkMacSignature(resolve(resources, "../.."));
  console.log("PASS desktop update configuration and dependencies", resources);
}
