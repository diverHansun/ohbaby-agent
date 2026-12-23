import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { manifest, prepareWorkspace, verify, version } from "./release.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "exec-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = { name: "ohbaby-exec", version: version(), private: true };
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  // Minimal ELF headers exercise package validation only. Native jobs run the binaries.
  for (const [arch, machine] of [
    ["x64", 62],
    ["arm64", 183],
  ]) {
    const dir = join(root, "bin", "linux-" + arch);
    mkdirSync(dir, { recursive: true });
    const file = Buffer.alloc(64);
    file.write("7f454c460201", "hex");
    file.writeUInt16LE(machine, 18);
    writeFileSync(join(dir, "ohbaby-exec"), file, { mode: 0o755 });
  }
  const meta = manifest(root, "linux");
  function update(data) {
    writeFileSync(join(root, "bin/manifest.json"), JSON.stringify(data));
  }
  update(meta);
  return { root, pkg, meta, update };
}

test("Linux packages are private, complete and cannot pass the four-target gate", (t) => {
  const { root, pkg, meta } = fixture(t);
  assert.deepEqual(verify(root, "linux"), meta);
  assert.throws(() => verify(root, "full"));
  assert.throws(() => manifest(root, "full"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ ...pkg, private: false }),
  );
  assert.throws(() => verify(root, "linux"));
});

test("rejects missing, duplicate, extra, swapped, stale or corrupt manifest entries", (t) => {
  const { root, meta, update } = fixture(t);
  const [a, b] = meta.targets;
  for (const targets of [
    [a],
    [a, a],
    [a, b, a],
    [{ ...a, path: b.path }, b],
    [{ ...a, arch: b.arch }, b],
    [{ ...a, sha256: b.sha256 }, b],
  ]) {
    update({ ...meta, targets });
    assert.throws(() => verify(root, "linux"));
  }
  update({ ...meta, version: meta.version + "-old" });
  assert.throws(() => verify(root, "linux"));
  update(meta);
  mkdirSync(join(root, "bin/android-arm64"));
  assert.throws(() => verify(root, "linux"));
});

test("rejects swapped or missing executables even when regenerating the manifest", (t) => {
  const { root, meta } = fixture(t);
  const file = join(root, meta.targets[0].path);
  const bytes = Buffer.alloc(64);
  bytes.write("7f454c460201", "hex");
  bytes.writeUInt16LE(183, 18);
  writeFileSync(file, bytes);
  assert.throws(() => manifest(root, "linux"));
  rmSync(file);
  assert.throws(() => manifest(root, "linux"));
});

test("compares npm and lock metadata to the Cargo package", (t) => {
  const { root, pkg } = fixture(t);
  mkdirSync(join(root, "daemon"));
  const fields = 'name = "ohbaby-exec"\nversion = "' + pkg.version + '"\n';
  writeFileSync(join(root, "daemon/Cargo.toml"), "[package]\n" + fields);
  writeFileSync(join(root, "daemon/Cargo.lock"), "[[package]]\n" + fields);
  assert.equal(version(root), pkg.version);
  writeFileSync(join(root, "daemon/Cargo.lock"), "");
  assert.throws(() => version(root), /Cargo.lock version/);
  writeFileSync(join(root, "daemon/Cargo.lock"), "[[package]]\n" + fields);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ ...pkg, version: pkg.version + "-old" }),
  );
  assert.throws(() => version(root), /npm version/);
});

test("prepares the complete workspace package offline and keeps existing files on failure", (t) => {
  const { root, pkg } = fixture(t);
  const workspace = join(root, "workspace");
  const source = join(root, "package");
  const archive = join(root, "exec.tgz");
  const meta = JSON.stringify({ name: pkg.name, version: pkg.version });
  mkdirSync(workspace);
  writeFileSync(join(workspace, "package.json"), meta);
  renameSync(join(root, "bin"), join(workspace, "bin"));
  mkdirSync(source);
  cpSync(join(workspace, "bin"), join(source, "bin"), { recursive: true });
  for (const file of ["LICENSE", "README.md"])
    writeFileSync(join(source, file), "");
  const mac = join(source, "bin/darwin-arm64");
  const win = join(source, "bin/win32-x64");
  mkdirSync(mac);
  mkdirSync(win);
  writeFileSync(
    join(mac, "ohbaby-exec"),
    Buffer.from("cffaedfe0c000001", "hex"),
    { mode: 0o755 },
  );
  const pe = Buffer.alloc(96);
  pe.write("MZ");
  pe.writeUInt32LE(64, 60);
  pe.write("PE", 64);
  pe.writeUInt16LE(0x8664, 68);
  writeFileSync(join(win, "ohbaby-exec.exe"), pe);
  const pack = () =>
    execFileSync("tar", [
      "-czf",
      archive,
      "-C",
      root,
      "package/package.json",
      "package/LICENSE",
      "package/README.md",
      "package/bin/manifest.json",
      ...manifest(source, "full").targets.map((t) => "package/" + t.path),
    ]);
  writeFileSync(join(source, "package.json"), meta);
  pack();
  assert.throws(() => prepareWorkspace(workspace, archive), /Invalid manifest/);
  const complete = manifest(source, "full");
  writeFileSync(join(source, "bin/manifest.json"), JSON.stringify(complete));
  writeFileSync(
    join(source, "package.json"),
    JSON.stringify({ name: pkg.name, version: "99.0.0" }),
  );
  pack();
  assert.throws(() => prepareWorkspace(workspace, archive), /99.0.0/);
  assert.deepEqual(
    JSON.parse(readFileSync(join(workspace, "bin/manifest.json"))),
    manifest(workspace, "linux"),
  );
  writeFileSync(join(source, "package.json"), meta);
  pack();
  prepareWorkspace(workspace, archive);
  const [backup] = readdirSync(join(workspace, "dist"));
  assert.match(backup, /-previous$/);
  assert.deepEqual(
    JSON.parse(readFileSync(join(workspace, "dist", backup, "manifest.json"))),
    manifest(source, "linux"),
  );
  rmSync(archive);
  prepareWorkspace(workspace);
  assert.deepEqual(verify(workspace, "full"), complete);
});
