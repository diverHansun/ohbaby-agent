import { defineConfig } from "tsup";

export default defineConfig({
  define: { OHBABY_SHELL_GRAMMAR_ASSETS: JSON.stringify("./assets/") },
  entry: {
    index: "src/index.ts",
    // Loaded alone by the desktop main process.
    "process-identity": "src/shell/process-identity.ts",
    // Loaded by the CLI before it decides whether to load the agent.
    home: "src/paths/ohbaby-home.ts",
  },
  format: ["esm"],
  dts: false,
  splitting: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  outDir: "dist",
  treeshake: true,
  minify: false,
  shims: true,
  external: [
    "fs",
    "path",
    "os",
    "child_process",
    "readline",
    "stream",
    "util",
    "events",
    "crypto",
    "http",
    "https",
    "url",
    "net",
    "tls",
    "zlib",
    "ohbaby-sdk",
    "ohbaby-llm",
  ],
});
