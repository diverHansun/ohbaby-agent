import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("patch releases reuse the last Exec until a build input changes", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ohbaby-version-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const binary = "packages/ohbaby-exec";
  for (const file of [
    "scripts/release-patch.mjs",
    "scripts/exec-inputs.mjs",
    "package.json",
    ...["cli", "agent", "sdk", "server", "llm", "exec"].map(
      (name) => "packages/ohbaby-" + name + "/package.json",
    ),
    "apps/ohbaby-web/package.json",
    "apps/ohbaby-desktop/package.json",
    ...[
      "scripts/build.mjs",
      "scripts/release.mjs",
      "daemon/Cargo.lock",
      "daemon/Cargo.toml",
    ].map((name) => binary + "/" + name),
  ])
    cpSync(file, join(cwd, file));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const version = (dir = ".") =>
    JSON.parse(readFileSync(join(cwd, dir, "package.json"))).version;
  const registry = join(cwd, "registry.cjs");
  const run = (...args) =>
    execFileSync(process.execPath, ["scripts/release-patch.mjs", ...args], {
      cwd,
      env: { ...process.env, npm_execpath: registry },
      stdio: "pipe",
    });
  const original = version(binary);
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-qm",
    "fixture",
  );
  assert.throws(() => run(), /revision|Needed a single revision/i);
  git("tag", "--no-sign", "v" + original);
  writeFileSync(registry, "process.exit(1)");
  assert.throws(() => run());
  writeFileSync(registry, 'console.log(JSON.stringify("sha512-published"))');
  const first = version();
  run("--dry-run", "--with-exec");
  assert.equal(version(), first);
  writeFileSync(join(cwd, binary, "README.md"), "docs only");
  run();
  assert.notEqual(version(), first);
  assert.equal(version(binary), original);
  assert.equal(version("apps/ohbaby-desktop"), version());
  writeFileSync(join(cwd, binary, "daemon/build.rs"), "fn main() {}");
  run();
  assert.equal(version(binary), version());
  assert.equal(version("packages/ohbaby-agent"), version());
  run("--with-exec");
  assert.equal(version(binary), version());
});
