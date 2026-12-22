import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { machine, release, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(import.meta.dirname, "..");
const native = process.platform + "-" + process.arch;
const platforms = [
  ["linux-x64", "x86_64-unknown-linux-musl", "ubuntu-latest"],
  ["linux-arm64", "aarch64-unknown-linux-musl", "ubuntu-24.04-arm"],
  ["darwin-arm64", "aarch64-apple-darwin", "macos-latest"],
  ["win32-x64", "x86_64-pc-windows-msvc", "windows-latest"],
].map(([name, target, runner]) => {
  const [platform, arch] = name.split("-");
  const path =
    "bin/" + name + "/ohbaby-exec" + (platform === "win32" ? ".exe" : "");
  return { name, target, runner, platform, arch, path };
});

function targets(scope) {
  if (scope === "full") return platforms;
  if (scope === "linux") return platforms.filter((t) => t.platform === "linux");
  if (scope === "native") {
    const host = platforms.find((t) => t.name === native);
    assert(host, "Unsupported build host: " + native);
    return [host];
  }
  throw new Error("Expected full, linux or native scope");
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function version(root = source) {
  const toml = readFileSync(join(root, "daemon/Cargo.toml"), "utf8");
  const lock = readFileSync(join(root, "daemon/Cargo.lock"), "utf8");
  const cargo = toml.match(
    /^\[package\]\s+name = "ohbaby-exec"\s+version = "([^"]+)"/m,
  )?.[1];
  assert(cargo, "Missing Cargo package version");
  assert.equal(
    lock.match(/^name = "ohbaby-exec"\s+version = "([^"]+)"/m)?.[1],
    cargo,
    "Cargo.lock version",
  );
  assert.equal(
    readJson(join(root, "package.json")).version,
    cargo,
    "npm version",
  );
  return cargo;
}

function build(expectedName = native) {
  const [host] = targets("native");
  assert.equal(host.name, expectedName, "Wrong build runner");
  assert.equal(
    /^(aarch64|arm64)$/i.test(machine())
      ? "arm64"
      : /^(x86_64|amd64)$/i.test(machine())
        ? "x64"
        : machine(),
    host.arch,
    "Wrong build machine",
  );
  console.log(
    host,
    version(),
    release(),
    machine(),
    process.env.GITHUB_SHA ?? "local",
  );
  const cwd = join(source, "daemon");
  execFileSync("rustc", ["-Vv"], { cwd, stdio: "inherit" });
  const env = { ...process.env };
  if (host.platform === "win32")
    env.RUSTFLAGS = "-C target-feature=+crt-static";
  execFileSync(
    "cargo",
    ["build", "--release", "--locked", "--target", host.target],
    { cwd, env, stdio: "inherit" },
  );
  mkdirSync(join(source, "bin", host.name), { recursive: true });
  copyFileSync(
    join(cwd, "target", host.target, "release", host.path.split("/").at(-1)),
    join(source, host.path),
  );
}

// Check the file format and machine type before trusting filenames or digests.
function checkMachine(bytes, { platform, arch, path }) {
  if (platform === "linux") {
    assert.equal(bytes.subarray(0, 6).toString("hex"), "7f454c460201", path);
    assert.equal(bytes.readUInt16LE(18), arch === "x64" ? 62 : 183, path);
  } else if (platform === "darwin") {
    assert.equal(
      bytes.subarray(0, 8).toString("hex"),
      "cffaedfe0c000001",
      path,
    );
  } else {
    assert.equal(bytes.subarray(0, 2).toString(), "MZ", path);
    const pe = bytes.readUInt32LE(60);
    assert.equal(bytes.readUInt32LE(pe), 0x4550, path);
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, path);
  }
}

export function manifest(root, scope, expectedVersion = version()) {
  const entries = targets(scope).map((entry) => {
    const { platform, arch, path } = entry;
    const file = join(root, path);
    assert(lstatSync(file).isFile(), path);
    const bytes = readFileSync(file);
    checkMachine(bytes, entry);
    return {
      platform,
      arch,
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  return { version: expectedVersion, targets: entries };
}

function expectedFiles(scope) {
  return [
    "package.json",
    "README.md",
    "LICENSE",
    "bin/manifest.json",
    ...targets(scope).map((t) => t.path),
  ].sort();
}

export function verify(root, scope, expectedVersion = version()) {
  const pkg = readJson(join(root, "package.json"));
  assert.equal(pkg.name, "ohbaby-exec");
  assert.equal(pkg.version, expectedVersion);
  assert.equal(
    pkg.private === true,
    scope !== "full",
    "Only full packages may be public",
  );
  const actual = readJson(join(root, "bin/manifest.json"));
  const expected = manifest(root, scope, expectedVersion);
  assert.deepEqual(actual, expected, "Invalid manifest or SHA-256");
  const files = readdirSync(join(root, "bin"), {
    recursive: true,
    withFileTypes: true,
  });
  const paths = files.map((f) =>
    relative(root, join(f.parentPath, f.name)).replaceAll("\\", "/"),
  );
  assert.deepEqual(
    paths.sort(),
    [
      "bin/manifest.json",
      ...targets(scope).flatMap((t) => ["bin/" + t.name, t.path]),
    ].sort(),
  );
  for (const t of expected.targets) {
    const stat = lstatSync(join(root, t.path));
    if (process.platform !== "win32" && t.platform !== "win32")
      assert(stat.mode & 0o111, t.path);
    console.log(t.path, stat.size, "bytes", t.sha256);
  }
  return expected;
}

export function unpack(tarball, dest, scope) {
  // Git Bash may shadow system tar with a build that misreads drive letters.
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const files = execFileSync(tar, ["-tzf", tarball], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/);
  assert.deepEqual(
    files.sort(),
    expectedFiles(scope).map((file) => "package/" + file),
  );
  mkdirSync(dest, { recursive: true });
  const root = join(dest, "package");
  mkdirSync(root); // Do not overlay a previous unpack, or follow an existing link.
  execFileSync(tar, ["-xzf", tarball, "-C", dest]);
  verify(root, scope);
  return root;
}

function checkPackHost(scope) {
  if (
    process.platform === "win32" &&
    targets(scope).some((t) => t.platform !== "win32")
  )
    throw new Error(
      "Pack Unix binaries on a Unix host to preserve executable modes",
    );
}

export function pack(scope, output = join(source, "dist")) {
  checkPackHost(scope);
  const meta = manifest(source, scope);
  // Artifact transfer drops execute bits. Restore them before npm packs the files.
  for (const t of meta.targets) {
    if (t.platform !== "win32") chmodSync(join(source, t.path), 0o755);
  }
  writeFileSync(
    join(source, "bin/manifest.json"),
    JSON.stringify(meta, null, 2) + "\n",
  );
  const stage = mkdtempSync(join(tmpdir(), "ohbaby-exec-pack-"));
  try {
    const pkg = readJson(join(source, "package.json"));
    delete pkg.scripts;
    if (scope !== "full") pkg.private = true;
    writeFileSync(
      join(stage, "package.json"),
      JSON.stringify(pkg, null, 2) + "\n",
    );
    for (const file of ["LICENSE", "README.md", "bin"]) {
      // Preserve extra files for the allow-list check so stale targets cannot slip through.
      cpSync(join(source, file), join(stage, file), { recursive: true });
    }
    verify(stage, scope);
    const npmPack = (args) =>
      JSON.parse(
        execFileSync(
          process.platform === "win32" ? "npm.cmd" : "npm",
          ["pack", "--json", ...args],
          {
            cwd: stage,
            encoding: "utf8",
            shell: process.platform === "win32",
          },
        ),
      )[0];
    const dry = npmPack(["--dry-run"]);
    assert.deepEqual(dry.files.map((f) => f.path).sort(), expectedFiles(scope));
    const packed = npmPack([]);
    console.log(
      packed.filename,
      "packed",
      packed.size,
      "unpacked",
      packed.unpackedSize,
    );
    const archive = join(stage, packed.filename);
    unpack(archive, join(stage, "extracted"), scope);
    mkdirSync(output, { recursive: true });
    copyFileSync(archive, join(output, packed.filename));
    copyFileSync(
      join(stage, "bin/manifest.json"),
      join(output, "manifest.json"),
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [, , action, scope, arg] = process.argv;
  switch (action) {
    case "matrix":
      console.log(JSON.stringify(targets(scope)));
      break;
    case "build":
      build(scope);
      break;
    case "pack":
      pack(scope, arg);
      break;
    case "check":
      checkPackHost(scope);
      verify(source, scope);
      break;
    case "unpack":
      unpack(arg, resolve("dist"), scope);
      break;
    default:
      throw new Error("Expected matrix, build, pack, check or unpack");
  }
}
