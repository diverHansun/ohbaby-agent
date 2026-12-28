import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unpackedPath } from "./paths.js";

afterEach(() => vi.unstubAllGlobals());

it("does not redirect a regular CLI under a directory named runtime.asar", () => {
  const file = path.resolve("runtime.asar/node_modules/a/rg");
  expect(unpackedPath(file)).toBe(file);
});

// Only the unpacked copy exists here, so these fail if an archive path leaks.
describe("bundled programs in a packaged app", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-unpacked-")),
    );
    vi.stubGlobal("process", { ...process, resourcesPath: root });
    const archived = (name: string): string =>
      path.join(root, "runtime.asar", "node_modules", name);
    vi.resetModules();
    vi.doMock("node:module", async (importOriginal) => ({
      ...(await importOriginal<Record<string, unknown>>()),
      createRequire: (): unknown =>
        Object.assign(
          (): unknown => ({ rgPath: archived("@vscode/ripgrep-x/bin/rg") }),
          { resolve: archived },
        ),
    }));
  });
  afterEach(async () => {
    vi.doUnmock("node:module");
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  it("starts ripgrep from its real path", async () => {
    const { resolveBundledRipgrepPath } =
      await import("../tools/utils/ripgrep-search.js");
    expect(resolveBundledRipgrepPath()).toBe(
      path.join(
        root,
        "runtime.asar.unpacked/node_modules/@vscode/ripgrep-x/bin/rg",
      ),
    );
  });

  it("reads remote executors from their real path", async () => {
    const exec = path.join(
      root,
      "runtime.asar.unpacked/node_modules/ohbaby-exec",
    );
    const targets = [
      {
        platform: "linux",
        arch: "x64",
        path: "bin/linux-x64/ohbaby-exec",
        sha256: "a".repeat(64),
      },
    ];
    await fs.mkdir(path.join(exec, "bin"), { recursive: true });
    await fs.writeFile(
      path.join(exec, "bin/manifest.json"),
      JSON.stringify({ version: "1.2.3", targets }),
    );
    const { readRelease } = await import("../execution/ssh/release.js");
    expect(readRelease()).toEqual({ version: "1.2.3", targets, root: exec });
  });
});
