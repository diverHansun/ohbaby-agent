import { defineConfig } from "tsup";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/bin.ts",
    "src/tui-entry.ts",
    // Run alone by the install scripts.
    "src/daemon-check.ts",
    // Loaded alone by the desktop app.
    "src/install/install-lock.ts",
  ],
  format: ["esm"],
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  outDir: "dist",
  treeshake: true,
  minify: false,
  external: [
    // Without splitting, it would silently be bundled into bin.js. This matches
    // the import as written, so only files directly in src can load it.
    "./tui-entry.js",
    "ohbaby-agent",
    "ohbaby-sdk",
    "ohbaby-server",
    "react",
    "ink",
    "yargs",
    "yargs/helpers",
    "yargs/yargs",
  ],
});
