import path from "node:path";
import { listFilesWithRipgrep } from "../tools/utils/ripgrep-files.js";
import {
  searchWithRipgrep,
  resolveBundledRipgrepPath,
} from "../tools/utils/ripgrep-search.js";
import type { GrepRequest, SearchCompletion } from "./types.js";

/** Enumerate names only. Pass rg bounded batches of checked regular files, never a directory. */
export async function localGrep(input: GrepRequest): Promise<SearchCompletion> {
  const executablePath = resolveBundledRipgrepPath();
  const filter = input.filter;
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
  let binaryFileCount = 0;
  while (candidates.length) {
    input.signal.throwIfAborted();
    const batch: string[] = [];
    let length = 0;
    while (length < 12000 && batch.length < 128) {
      const file = candidates.pop();
      if (file === undefined) break;
      if (!(await filter.allowFile(file))) {
        restricted = true;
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
    if (result.stopReason) return { ...result, binaryFileCount, restricted };
  }
  return { ...scan, restricted, binaryFileCount };
}
