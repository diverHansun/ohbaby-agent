import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    // Loaded alone by the desktop main process.
    "startup-records": "src/runtime/daemon/startup-records.ts",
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
  external: ["ohbaby-agent", "ohbaby-sdk"],
});
