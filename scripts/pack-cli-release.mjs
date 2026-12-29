// Pack the staged production dependencies as the standalone CLI download.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import product from "../package.json" with { type: "json" };

const formats = {
  "darwin-arm64": "tar.gz",
  "linux-arm64": "tar.gz",
  "linux-x64": "tar.gz",
  "win32-x64": "zip",
};
export const cliPlatforms = Object.keys(formats);

export function cliArchiveName(version, platform) {
  assert(cliPlatforms.includes(platform), "Unsupported platform: " + platform);
  return "ohbaby-cli-" + version + "-" + platform + "." + formats[platform];
}

// Git Bash may shadow the system tar, which is the one that can write ZIP files.
const tar =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";
const tarOptions = {
  // Files keep neither the build account on Linux nor extended attributes on macOS.
  linux: ["--owner=0", "--group=0", "--numeric-owner"],
  darwin: ["--no-xattrs"],
};

export function packCli(
  modules,
  out,
  version = product.version,
  platform = process.platform + "-" + process.arch,
) {
  assert.equal(basename(modules), "node_modules");
  const root = dirname(modules);
  const name = cliArchiveName(version, platform);
  const archive = join(resolve(out), name);
  // Windows tar arguments are limited to the system code page, so give it an ASCII
  // name in its working directory. Writing to stdout would pad the ZIP with zeros.
  const local = process.platform === "win32" && randomUUID() + "-" + name;
  // stage.mjs already removed links, source maps and declarations for both packages.
  mkdirSync(out, { recursive: true });
  try {
    execFileSync(
      tar,
      [
        ...(tarOptions[process.platform] ?? []),
        "-acf",
        local || archive,
        "node_modules",
      ],
      {
        cwd: root,
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        stdio: "inherit",
      },
    );
    if (local) copyFileSync(join(root, local), archive);
  } finally {
    if (local) rmSync(join(root, local), { force: true });
  }
  return archive;
}

// Read from stdin for the same reason. GNU tar does not detect gzip there.
export function unpackCli(archive, to) {
  const input = openSync(archive, "r");
  try {
    execFileSync(tar, [process.platform === "linux" ? "-xzf" : "-xf", "-"], {
      cwd: to,
      stdio: [input, "inherit", "inherit"],
    });
  } finally {
    closeSync(input);
  }
}

// Run outside the checkout so nothing resolves from the workspace. --help loads
// the agent, which --version alone does not.
export function checkCliArchive(archive, version = product.version) {
  const temp = mkdtempSync(join(tmpdir(), "ohbaby-cli-check-"));
  try {
    unpackCli(archive, temp);
    assert.deepEqual(readdirSync(temp), ["node_modules"]);
    const dist = join(temp, "node_modules/ohbaby-cli/dist");
    // None of the commands below notices a build without the Web UI.
    assert(
      existsSync(join(dist, "web/index.html")),
      "The CLI archive has no dist/web/index.html",
    );
    const run = (flag) =>
      execFileSync(process.execPath, [join(dist, "bin.js"), flag], {
        cwd: temp,
        env: { ...process.env, OHBABY_HOME: join(temp, "home") },
        encoding: "utf8",
      });
    assert.equal(run("--version").trim(), version);
    const info = JSON.parse(run("--install-info"));
    assert.equal(info.version, version);
    assert.equal(info.arch, process.arch);
    assert.match(run("--help"), /ohbaby serve/);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [modules, out] = process.argv.slice(2);
  assert(
    modules && out,
    "Usage: node scripts/pack-cli-release.mjs <stage/node_modules> <output>",
  );
  const archive = packCli(resolve(modules), out);
  checkCliArchive(archive);
  console.log("PASS CLI archive", archive, statSync(archive).size, "bytes");
}
