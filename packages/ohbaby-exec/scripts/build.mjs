import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync } from "node:fs";
import { machine, release } from "node:os";
import { join } from "node:path";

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

export function targets(scope) {
  if (scope === "full") return platforms;
  if (scope === "linux") return platforms.filter((t) => t.platform === "linux");
  if (scope === "native") {
    const host = platforms.find((t) => t.name === native);
    assert(host, "Unsupported build host: " + native);
    return [host];
  }
  throw new Error("Expected full, linux or native scope");
}

export function build(source, version, expectedName = native) {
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
    version,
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
