// Prepare version files only. No commit, tag, upload or registry write.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { execInputsChanged } from "./exec-inputs.mjs";
import { version } from "../packages/ohbaby-exec/scripts/release.mjs";

const { values: flags } = parseArgs({
  options: {
    "with-exec": { type: "boolean" },
    "dry-run": { type: "boolean" },
  },
});
const read = (path) => readFileSync(path, "utf8");
const exec = "packages/ohbaby-exec";
const current = JSON.parse(read("package.json")).version;
assert.match(current, /^\d+\.\d+\.\d+$/);
const next = current.replace(/\d+$/, (n) => String(Number(n) + 1));
const previous = version();

function needsExec() {
  if (flags["with-exec"]) return true;
  if (execInputsChanged(previous)) return true;
  const published = execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "view",
      "ohbaby-exec@" + previous,
      "dist.integrity",
      "--json",
    ],
    { encoding: "utf8" },
  );
  assert.match(
    JSON.parse(published),
    /^sha512-\S+$/,
    "Cannot verify previously published Exec",
  );
  return false;
}

const update = needsExec();
const edits = new Map();
function bumpJson(path, expected) {
  const data = read(path);
  assert.equal(JSON.parse(data).version, expected, path);
  const newer = data.replace(
    /"version":\s*"[^"]+"/,
    '"version": "' + next + '"',
  );
  assert.equal(JSON.parse(newer).version, next, path);
  edits.set(path, newer);
}
bumpJson("package.json", current);
for (const name of [
  "apps/ohbaby-web",
  "apps/ohbaby-desktop",
  "packages/ohbaby-agent",
  "packages/ohbaby-cli",
  "packages/ohbaby-llm",
  "packages/ohbaby-sdk",
  "packages/ohbaby-server",
]) {
  bumpJson(name + "/package.json", current);
}
if (update) {
  bumpJson(exec + "/package.json", previous);
  for (const file of ["Cargo.lock", "Cargo.toml"]) {
    const path = exec + "/daemon/" + file;
    const data = read(path);
    const changed = data.replace(
      /(name = "ohbaby-exec"\s+version = ")[^"]+"/,
      (_, prefix) => prefix + next + '"',
    );
    assert.notEqual(data, changed, path);
    edits.set(path, changed);
  }
}
console.log(
  "Product",
  current,
  "→",
  next,
  "| ohbaby-exec",
  previous,
  update ? "→ " + next : "(reuse published package)",
);
if (!flags["dry-run"]) {
  for (const [path, data] of edits) writeFileSync(path, data);
  assert.equal(version(), update ? next : previous);
}
