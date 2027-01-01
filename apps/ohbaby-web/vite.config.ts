import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * KaTeX's stylesheet lists WOFF2, WOFF and TTF for every font. Every browser
 * the Web supports reads WOFF2, so the build keeps only those (~250KB instead
 * of ~1MB).
 */
function katexWoff2Only(): Plugin {
  return {
    name: "ohbaby-katex-woff2",
    enforce: "pre",
    transform(code, id) {
      if (
        !/\/katex\/dist\/katex\.min\.css(?:\?|$)/u.test(
          id.replaceAll("\\", "/"),
        )
      )
        return;
      return {
        code: code.replace(
          /,url\([^)]*\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/gu,
          "",
        ),
        map: null,
      };
    },
  };
}

/**
 * Three.js ships no single file that a page can inline, so this bundles it
 * into one script with the global `THREE` and exports the script's text. The
 * full MIT licence goes on top, because that text is a copy of the software.
 */
function threeSource(): Plugin {
  const id = "virtual:three-source";
  const resolved = `\0${id}`;
  return {
    name: "ohbaby-three-source",
    resolveId: (source) => (source === id ? resolved : undefined),
    async load(source) {
      if (source !== resolved) return;
      const license = await readFile(
        new URL("./node_modules/three/LICENSE", import.meta.url),
        "utf8",
      );
      const result = await build({
        stdin: {
          contents: 'export * from "three";',
          resolveDir: fileURLToPath(new URL(".", import.meta.url)),
        },
        banner: { js: `/*!\n${license.trim()}\n*/` },
        bundle: true,
        format: "iife",
        globalName: "THREE",
        minify: true,
        platform: "browser",
        target: "es2022",
        write: false,
      });
      return {
        code: `export default ${JSON.stringify(result.outputFiles[0].text)};`,
        map: { mappings: "" },
      };
    },
  };
}

export default defineConfig({
  build: {
    emptyOutDir: true,
    sourcemap: true,
    target: "es2022",
  },
  plugins: [react(), katexWoff2Only(), threeSource()],
});
