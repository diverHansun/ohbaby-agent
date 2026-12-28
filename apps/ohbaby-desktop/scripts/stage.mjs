import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import yaml from "js-yaml";
import {
  unpack,
  verify,
} from "../../../packages/ohbaby-exec/scripts/release.mjs";

const root = resolve(import.meta.dirname, "../../..");
const stage = join(root, "apps/ohbaby-desktop/dist/stage");
const modules = join(stage, "node_modules");
const archive = process.env.OHBABY_EXEC_TARBALL;
assert(
  archive,
  "Set OHBABY_EXEC_TARBALL to the verified full ohbaby-exec archive",
);
const read = (name) =>
  JSON.parse(readFileSync(join(root, name, "package.json"), "utf8"));
const product = read(".").version;
const packages = readdirSync(join(root, "packages")).filter((name) =>
  name.startsWith("ohbaby-"),
);
for (const dir of [
  "apps/ohbaby-desktop",
  "apps/ohbaby-web",
  ...packages.filter((p) => p !== "ohbaby-exec").map((p) => "packages/" + p),
]) {
  assert.equal(read(dir).version, product, dir);
}
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
const exec = unpack(resolve(archive), stage, "full");

// Install from the committed lockfile. pnpm 9 deploy re-resolves ranges.
for (const file of [
  "package.json",
  ...packages.map((name) => "packages/" + name + "/package.json"),
]) {
  cpSync(join(root, file), join(stage, file));
}
// A hoisted install links every importer in the lockfile, workspace or not.
// Drop the apps so their frontend dependencies stay out of the backend.
const lock = yaml.load(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"));
for (const app of ["apps/ohbaby-desktop", "apps/ohbaby-web"]) {
  assert(lock.importers[app], app);
  delete lock.importers[app];
}
writeFileSync(
  join(stage, "pnpm-lock.yaml"),
  yaml.dump(lock, { lineWidth: -1 }),
);
writeFileSync(
  join(stage, "pnpm-workspace.yaml"),
  "packages:\n  - packages/*\n",
);
execFileSync(
  process.execPath,
  [
    process.env.npm_execpath,
    "install",
    "--prod",
    "--ignore-scripts",
    "--frozen-lockfile",
    "--config.node-linker=hoisted",
  ],
  {
    cwd: stage,
    stdio: "inherit",
  },
);
// Put workspaces beside external modules, retaining nested dependency versions.
// Installer formats need real files rather than links back to this checkout.
for (const name of packages) {
  const to = join(modules, name);
  if (name === "ohbaby-exec") {
    renameSync(exec, to);
    continue;
  }
  const from = join(stage, "packages", name);
  for (const dep of packages)
    rmSync(join(from, "node_modules", dep), { recursive: true, force: true });
  cpSync(join(root, "packages", name, "dist"), join(from, "dist"), {
    recursive: true,
  });
  cpSync(join(root, "LICENSE"), join(from, "LICENSE"));
  renameSync(from, to);
}
for (const name of [".modules.yaml", ".pnpm"])
  rmSync(join(modules, name), { recursive: true, force: true });
for (const entry of readdirSync(modules, {
  recursive: true,
  withFileTypes: true,
})) {
  const path = join(entry.parentPath, entry.name);
  if (entry.name === ".bin" && entry.isDirectory())
    rmSync(path, { recursive: true });
  if (entry.isSymbolicLink())
    assert.equal(basename(entry.parentPath), ".bin", path);
  // Nothing reads type declarations or source maps at run time.
  if (entry.isFile() && /\.(?:d\.[cm]?ts|map)$/.test(entry.name))
    rmSync(path, { force: true });
}
verify(join(modules, "ohbaby-exec"), "full");
// Preserve the original artwork, adding transparent margins to meet the macOS icon size.
const sharp = createRequire(join(modules, "ohbaby-agent/package.json"))(
  "sharp",
);
await sharp(join(root, "assets/images/lychee-logo.png"))
  .resize(512, 512, {
    fit: "contain",
    withoutEnlargement: true,
    background: "#00000000",
  })
  .toFile(join(stage, "icon.png"));
