import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const exec = "packages/ohbaby-exec";

export function execInputsChanged(previous) {
  const tag = "refs/tags/v" + previous;
  // A missing tag (e.g. shallow clone) is an error. A pre-Exec tag means first release.
  git("rev-parse", "--verify", tag + "^{commit}");
  if (!git("ls-tree", tag, exec + "/package.json")) return true;
  assert.equal(
    JSON.parse(git("show", tag + ":" + exec + "/package.json")).version,
    previous,
  );
  const inputs = [
    exec + "/daemon/src",
    exec + "/daemon/Cargo.toml",
    exec + "/daemon/Cargo.lock",
    exec + "/daemon/build.rs",
    exec + "/daemon/.cargo",
    exec + "/daemon/rust-toolchain.toml",
    exec + "/scripts/build.mjs",
    ".github/workflows/ohbaby-exec.yml",
    ".cargo",
  ];
  return Boolean(
    git("diff", "--name-only", tag, "--", ...inputs) ||
    git("ls-files", "--others", "--exclude-standard", "--", ...inputs),
  );
}
