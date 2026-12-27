import { access, constants, open } from "node:fs/promises";
import {
  regularReadFlags,
  assertOpenedIdentity,
} from "../tools/utils/text-files.js";
import path from "node:path";
import {
  deniedDescendant,
  isAccessDenied,
  listFilesWithRipgrep,
} from "../tools/utils/ripgrep-files.js";
import {
  searchWithRipgrep,
  resolveBundledRipgrepPath,
} from "../tools/utils/ripgrep-search.js";
import type { GrepRequest, SearchCompletion } from "./types.js";

/** Enumerate names only. Pass rg bounded batches of checked regular files, never a directory. */
export async function localGrep(input: GrepRequest): Promise<SearchCompletion> {
  const executablePath = resolveBundledRipgrepPath();
  const filter = input.filter;
  if (input.fileOnly && input.identity) {
    const file = await open(input.target, regularReadFlags(true));
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile()) throw new Error("Search target is no longer a file");
      assertOpenedIdentity(stat, input.identity);
      const result = await searchWithRipgrep({
        ...input,
        executablePath,
        inputFd: file.fd,
      });
      const end = await file.stat({ bigint: true });
      if (end.ctimeNs !== stat.ctimeNs || end.size !== stat.size)
        throw new Error("File changed during search");
      return result;
    } finally {
      await file.close();
    }
  }
  if (!filter || input.fileOnly)
    return searchWithRipgrep({ ...input, executablePath });
  const candidates: string[] = [];
  const scan = await listFilesWithRipgrep({
    executablePath,
    cwd: input.cwd,
    pattern: "**",
    grepCandidates: true,
    include: input.include,
    filter,
    signal: input.signal,
    onPath(value) {
      candidates.push(path.join(input.cwd, value));
      return undefined;
    },
  });
  candidates.reverse();
  let restricted = filter.restricted;
  let partial = !!scan.partial;
  let binaryFileCount = 0;
  while (candidates.length) {
    input.signal.throwIfAborted();
    const batch: string[] = [];
    let length = 0;
    while (length < 12000 && batch.length < 128) {
      const file = candidates.pop();
      if (file === undefined) break;
      try {
        if (!(await filter.allowFile(file))) {
          restricted = true;
          continue;
        }
      } catch (error) {
        if (
          !isAccessDenied(error) ||
          error.syscall !== "realpath" ||
          error.path !== file ||
          !(await deniedDescendant(input.cwd, path.dirname(file)))
        )
          throw error;
        partial = true;
        continue;
      }
      // Only omit a refused ordinary descendant before handing it to rg.
      // A later error may concern an already reported match and stays fatal.
      try {
        await access(file, constants.R_OK);
      } catch (error) {
        if (!isAccessDenied(error)) throw error;
        partial = true;
        continue;
      }
      length += Buffer.byteLength(file) + 3;
      batch.push(file);
    }
    if (!batch.length) continue;
    const result = await searchWithRipgrep({
      ...input,
      executablePath,
      include: undefined,
      fileOnly: true,
      targets: batch,
    });
    binaryFileCount += result.binaryFileCount;
    if (result.stopReason)
      return { ...result, binaryFileCount, restricted, partial };
  }
  return { ...scan, restricted, binaryFileCount, partial };
}
