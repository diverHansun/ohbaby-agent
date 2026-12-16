import nodeFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import { localFiles } from "./local.js";
import type { WorkspaceFiles } from "./types.js";

// Inspect calls afterwards: admission deliberately catches some failed probes.
export function watchHost(root: string): () => void {
  const spies = [
    ...(
      [
        "realpath",
        "stat",
        "lstat",
        "open",
        "readFile",
        "writeFile",
        "mkdir",
        "readdir",
        "access",
        "rename",
        "unlink",
        "link",
        "rm",
        "chmod",
      ] as const
    ).map((name) => vi.spyOn(fs, name)),
    ...(
      [
        "createReadStream",
        "createWriteStream",
        "statSync",
        "lstatSync",
        "openSync",
        "readFileSync",
        "writeFileSync",
        "mkdirSync",
        "readdirSync",
        "existsSync",
      ] as const
    ).map((name) => vi.spyOn(nodeFs, name)),
    vi.spyOn(nodeFs.realpathSync, "native"),
  ];
  return () => {
    const unexpected = spies.flatMap((spy) =>
      spy.mock.calls.filter((args) =>
        args.some(
          (arg) =>
            typeof arg === "string" &&
            (arg === root || arg.startsWith(root + path.sep)),
        ),
      ),
    );
    expect(unexpected).toEqual([]);
  };
}

// Back the logical workspace with a different directory, retaining native
// versions, cursor checks and atomic publication without emulating a filesystem.
export function redirectedFiles(
  workdir: string,
  backing: string,
): WorkspaceFiles {
  function target(value: string): string {
    if (value !== workdir && !value.startsWith(workdir + path.sep))
      throw new Error("Unexpected workspace path: " + value);
    return backing + value.slice(workdir.length);
  }
  return {
    id: backing,
    paths: localFiles.paths,
    realpath: async (value): Promise<string> => {
      await localFiles.realpath(target(value));
      return value;
    },
    targetPath: (value) => Promise.resolve(value),
    resourcePath: (value) => Promise.resolve(value),
    stat: (value, options) => localFiles.stat(target(value), options),
    mkdir: (value, options) => localFiles.mkdir(target(value), options),
    readdir: (value) => localFiles.readdir(target(value)),
    async readPage(input): ReturnType<WorkspaceFiles["readPage"]> {
      const page = await localFiles.readPage({
        ...input,
        filePath: target(input.filePath),
      });
      return { ...page, metadata: { ...page.metadata, path: input.filePath } };
    },
    readBounded: (input) =>
      localFiles.readBounded({ ...input, filePath: target(input.filePath) }),
    readWriteTarget: (input) =>
      localFiles.readWriteTarget({
        ...input,
        filePath: target(input.filePath),
      }),
    writeAtomic: (input) =>
      localFiles.writeAtomic({ ...input, filePath: target(input.filePath) }),
  };
}
