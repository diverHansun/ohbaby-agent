import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {} from "vitest/jsdom";

// Node 25's own Storage globals can shadow jsdom's browser storage in Vitest 2.
// DOM tests must use the Storage belonging to their window, on every Node version.
if (typeof jsdom !== "undefined") {
  for (const name of ["localStorage", "sessionStorage"] as const) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: jsdom.window[name],
    });
  }
}

const testHome = path.join(os.tmpdir(), "ohbaby-agent-vitest-home");

fs.mkdirSync(testHome, { recursive: true });

process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

// pnpm exec adds a cwd-dependent lookup directory. Keep the test runner's
// tools fixed when a fixture changes cwd. Override tests set PATH explicitly.
if (process.env.PATH)
  process.env.PATH = process.env.PATH.split(path.delimiter)
    .map((dir) => (dir === "./node_modules/.bin" ? path.resolve(dir) : dir))
    .join(path.delimiter);

// Fixture repositories must not inherit injected configuration from the runner.
for (const name of Object.keys(process.env)) {
  if (
    /^GIT_(?:CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)|PAGER|EXTERNAL_DIFF)$/u.test(
      name,
    )
  )
    delete process.env[name];
}
