const { cpSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const { join, dirname } = require("node:path");

// Embed the feed at build time. A running app never consults this variable.
const testFeed = process.env.OHBABY_DESKTOP_TEST_FEED;
function publishConfig() {
  if (!testFeed)
    return { provider: "github", owner: "diverHansun", repo: "ohbaby-agent" };
  const url = new URL(testFeed);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("OHBABY_DESKTOP_TEST_FEED requires a loopback HTTP URL");
  return { provider: "generic", url: url.href };
}

const signing = Boolean(process.env.CSC_LINK || process.env.CSC_KEYCHAIN);
const fingerprint = process.env.OHBABY_MAC_CERT_SHA1?.toUpperCase();
if (signing && !/^[0-9A-F]{40}$/.test(fingerprint ?? ""))
  throw new Error("Signing requires a 40-digit OHBABY_MAC_CERT_SHA1");

function runtime(context) {
  const resources =
    context.electronPlatformName === "darwin"
      ? `${context.packager.appInfo.productFilename}.app/Contents/Resources`
      : "resources";
  // Linux runs the backend with a standalone Node, which cannot read archives.
  return join(
    context.appOutDir,
    resources,
    context.electronPlatformName === "linux" ? "runtime" : "runtime.asar",
  );
}

module.exports = {
  appId: "ai.ohbaby.desktop",
  // Keep package.json's productName for the existing Electron user data directory.
  // Linux sets the display name in its desktop entry to preserve the /opt path.
  productName: process.platform === "linux" ? "ohbaby" : "ohbaby agent",
  executableName: "ohbaby",
  directories: {
    output: testFeed ? "dist/test-installers" : "dist/installers",
  },
  files: ["src/**/*", "package.json"],
  extraResources: [
    {
      from: "../ohbaby-web/src/i18n",
      to: "i18n",
      filter: ["locale.ts", "locales/*.ts"],
    },
    { from: "../../assets/images/lychee-logo.png", to: "lychee-logo.png" },
  ],
  artifactName: "ohbaby-agent-${version}-${os}-${arch}.${ext}",
  icon: "dist/stage/icon.png",
  npmRebuild: false,
  publish: publishConfig(),
  mac: {
    executableName: "ohbaby-agent",
    category: "public.app-category.developer-tools",
    target: ["dmg", "zip"],
    identity: signing ? fingerprint : "-",
    forceCodeSigning: signing,
    hardenedRuntime: false,
    notarize: false,
    signIgnore: ["/ohbaby-exec/bin/"],
  },
  win: { target: ["nsis"] },
  // deb.depends would replace electron-builder's default desktop libraries.
  deb: { fpm: ["--depends", "procps"] },
  linux: {
    target: ["deb"],
    category: "Development",
    syncDesktopName: true,
    executableName: "ohbaby-desktop",
    desktop: { entry: { Name: "ohbaby agent" } },
    maintainer: "ohbaby contributors <diverHansun@users.noreply.github.com>",
  },
  async afterPack(context) {
    const stage = join(__dirname, "dist/stage");
    const target = runtime(context);
    if (context.electronPlatformName !== "linux") {
      const { archiveRuntime } = require("./scripts/archive-runtime.cjs");
      await archiveRuntime(stage, target);
    } else {
      cpSync(join(stage, "node_modules"), join(target, "node_modules"), {
        recursive: true,
      });
      // Electron's system GLib conflicts with sharp/libvips on Linux.
      // Use the official standalone Node distribution provided by setup-node.
      if (
        process.platform !== "linux" ||
        /libnode\.so/.test(
          execFileSync("ldd", [process.execPath], { encoding: "utf8" }),
        )
      ) {
        throw new Error(
          "Build Linux packages using the official standalone Linux Node distribution",
        );
      }
      cpSync(process.execPath, join(target, "node"));
      cpSync(
        join(dirname(process.execPath), "../LICENSE"),
        join(target, "NODE-LICENSE"),
      );
    }
    await checkExec(context);
  },
  afterSign: checkExec,
};

async function checkExec(context) {
  const { verify } =
    await import("../../packages/ohbaby-exec/scripts/release.mjs");
  const dir =
    runtime(context) +
    (context.electronPlatformName === "linux" ? "" : ".unpacked");
  verify(join(dir, "node_modules/ohbaby-exec"), "full");
}
