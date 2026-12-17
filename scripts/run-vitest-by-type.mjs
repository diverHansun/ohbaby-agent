#!/usr/bin/env node
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const TEST_TYPES = new Set(["unit", "contract", "integration", "smoke"]);
const type = process.argv[2];

if (!TEST_TYPES.has(type)) {
  console.error(
    `Usage: node scripts/run-vitest-by-type.mjs <${Array.from(TEST_TYPES).join("|")}>`,
  );
  process.exit(1);
}

const root = process.cwd();
const searchRoots = ["packages", "apps", "tests"];
const ignoredDirectories = new Set(["node_modules", "dist", "coverage"]);
const suffixes = [`.${type}.test.ts`, `.${type}.test.tsx`];

function walk(directory) {
  const entries = readdirSync(directory);
  const files = [];

  for (const entry of entries) {
    if (ignoredDirectories.has(entry)) {
      continue;
    }

    const absolutePath = path.join(directory, entry);
    const stat = statSync(absolutePath);

    if (stat.isDirectory()) {
      files.push(...walk(absolutePath));
      continue;
    }

    if (suffixes.some((suffix) => entry.endsWith(suffix))) {
      files.push(path.relative(root, absolutePath));
    }
  }

  return files;
}

const testFiles = searchRoots
  .filter((searchRoot) => existsSync(path.join(root, searchRoot)))
  .flatMap((searchRoot) => walk(path.join(root, searchRoot)))
  .sort();

if (testFiles.length === 0) {
  console.log(`No ${type} test files found.`);
  process.exit(0);
}

const vitestEntry = path.join(root, "node_modules", "vitest", "vitest.mjs");
const vitestArgs = [vitestEntry, "run"];
if (type === "integration") {
  // Integration CLI packaging tests rebuild shared dist directories.
  vitestArgs.push("--no-file-parallelism");
}

// Stay well below the Windows command line limit, allowing quotes and a space per argument.
const argumentLength = (arg) => arg.length + 3;
const fileBudget =
  16_000 -
  [process.execPath, ...vitestArgs].reduce(
    (sum, arg) => sum + argumentLength(arg),
    0,
  );
const batches = [[]];
let remaining = fileBudget;
for (const file of testFiles) {
  const length = argumentLength(file);
  if (length > fileBudget) {
    console.error(`Test path exceeds the command line budget: ${file}`);
    process.exit(1);
  }
  if (length > remaining) {
    batches.push([]);
    remaining = fileBudget;
  }
  batches.at(-1).push(file);
  remaining -= length;
}

for (const [index, files] of batches.entries()) {
  if (batches.length > 1) {
    console.log(
      `Running ${type} batch ${index + 1}/${batches.length} (${files.length} files)`,
    );
  }
  const result = spawnSync(process.execPath, [...vitestArgs, ...files], {
    shell: false,
    stdio: "inherit",
  });
  if (result.error) {
    console.error(result.error);
  }
  if (result.error || result.status !== 0) {
    process.exit(result.status || 1);
  }
}
