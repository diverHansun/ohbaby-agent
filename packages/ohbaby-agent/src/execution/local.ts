import fs from "node:fs/promises";
import {
  localPathQueries,
  canonicalizeResourcePath,
} from "../utils/path-canonicalize.js";
import { fileVersion, type FileVersion } from "../tools/utils/file-versions.js";
import { readFilePage } from "../tools/utils/read-file-page.js";
import {
  readBoundedFile,
  readWriteTarget,
  writeTextFileAtomic,
} from "../tools/utils/text-files.js";
import {
  searchWithRipgrep,
  resolveBundledRipgrepPath,
} from "../tools/utils/ripgrep-search.js";
import { listFilesWithRipgrep } from "../tools/utils/ripgrep-files.js";
import { spawnLocalProcess } from "./local-process.js";
import type {
  ExecutionCapabilities,
  ToolCommandContext,
  WorkspaceFiles,
} from "./types.js";

export const localFiles: WorkspaceFiles = {
  ...localPathQueries,
  resourcePath: canonicalizeResourcePath,
  async stat(path, options) {
    const stats = await (options?.noFollow ? fs.lstat : fs.stat)(path, {
      bigint: true,
    });
    return {
      isDirectory: () => stats.isDirectory(),
      isFile: () => stats.isFile(),
      isSymbolicLink: () => stats.isSymbolicLink(),
      dev: Number(stats.dev),
      ino: Number(stats.ino),
      size: Number(stats.size),
      mtimeMs: Number(stats.mtimeNs) / 1e6,
      version: fileVersion(stats),
    };
  },
  async mkdir(path, options) {
    await fs.mkdir(path, options);
  },
  readdir: (path) => fs.readdir(path, { withFileTypes: true }),
  async readPage(input) {
    let version: FileVersion | undefined;
    const page = await readFilePage({
      ...input,
      onRead: (observed) => {
        version = observed;
      },
    });
    return { ...page, version };
  },
  readBounded: (input) =>
    readBoundedFile(
      input.filePath,
      input.limit,
      input.label,
      input.signal,
      input.expected,
      input,
    ),
  readWriteTarget: (input) =>
    readWriteTarget(input.filePath, input.previewBudget, input.signal),
  writeAtomic: (input) =>
    writeTextFileAtomic(
      input.filePath,
      typeof input.content === "string"
        ? input.content
        : Buffer.from(input.content),
      input.previous,
      input.signal,
      input.mode,
    ),
};

export const localExecution: ExecutionCapabilities = {
  fs: localFiles,
  search: {
    grep: async (input) =>
      searchWithRipgrep({
        ...input,
        executablePath: resolveBundledRipgrepPath(),
      }),
    glob: async (input) =>
      listFilesWithRipgrep({
        ...input,
        executablePath: resolveBundledRipgrepPath(),
      }),
  },
  process: { spawn: spawnLocalProcess },
};

export function localCommandContext(cwd = process.cwd()): ToolCommandContext {
  return { cwd, kind: "host-local" };
}
