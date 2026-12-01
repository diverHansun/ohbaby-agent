import { readdir, readFile } from "node:fs/promises";
import ts from "typescript";
import { expect, it } from "vitest";

it("keeps MCP core imports inside the protocol layer", async () => {
  const directory = new URL("../core/", import.meta.url);
  const violations: string[] = [];
  const filenames = await readdir(directory);
  for (const filename of filenames.filter((name) => name.endsWith(".ts"))) {
    const source = await readFile(new URL(filename, directory), "utf8");
    const references = ts.preProcessFile(source, true, true);
    for (const { fileName: specifier } of references.importedFiles) {
      if (
        (specifier.startsWith("./") && !specifier.split("/").includes("..")) ||
        specifier.startsWith("node:") ||
        specifier === "@modelcontextprotocol/client" ||
        specifier.startsWith("@modelcontextprotocol/client/")
      ) {
        continue;
      }
      violations.push(`${filename}: ${specifier}`);
    }
  }
  expect(violations).toEqual([]);
});
