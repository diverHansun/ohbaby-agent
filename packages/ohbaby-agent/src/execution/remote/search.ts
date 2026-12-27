import { excludedFileNames } from "../../sandbox/denylist.js";
import { directoryReadIdentity } from "./files.js";
import type { RemoteBinding } from "./environment.js";
import { posix, win32 } from "node:path";
import { z } from "zod";
import { remoteSearchRules } from "../../sandbox/search.js";
import { normalizeGlobPattern } from "../../tools/utils/ripgrep-files.js";
import type {
  GlobRequest,
  GrepRequest,
  SearchCompletion,
  SearchStopReason,
  WorkspaceSearch,
} from "../types.js";
import { ExecError, type ExecClient } from "./client.js";

const positive = z.number().int().safe().positive();
const count = z.number().int().safe().nonnegative();
const base = z.object({ path: z.string().min(1) });
const matches = z.array(
  base.extend({
    line: positive,
    text: z.string().optional(),
    matchStart: count,
    matchCount: count,
  }),
);
const fileCounts = z.array(
  base.extend({ lines: positive, occurrences: positive }),
);
const paths = z.array(z.string().min(1));
const result = z.object({
  stopReason: z
    .enum(["match-limit", "output-limit", "record-limit", "stdout-limit"])
    .optional(),
  restricted: z.boolean().optional(),
  partial: z.boolean().optional(),
  binaryFileCount: count,
});

export function remoteSearch(
  client: Pick<ExecClient, "request" | "protocolError"> & {
    readonly info: Pick<ExecClient["info"], "platform"> &
      Partial<Pick<ExecClient["info"], "capabilities">>;
  },
  binding: RemoteBinding,
): WorkspaceSearch {
  const windows = client.info.platform === "win32";
  const path = windows ? win32 : posix;

  async function search(
    input: GrepRequest | GlobRequest,
  ): Promise<SearchCompletion> {
    const grep = "onMatch" in input;
    if (!path.isAbsolute(input.cwd))
      throw new ExecError("EINVAL", "Expected an absolute search directory");
    const target = grep ? path.resolve(input.cwd, input.target) : input.cwd;
    const access = binding.read;
    const identity = client.info.capabilities?.includes("fs.readIdentity");
    const allowPartial =
      !(grep && input.fileOnly) &&
      client.info.capabilities?.includes("search.partial");
    if (
      access &&
      (access === "metadata" ||
        access.path !== target ||
        (access.kind === "file") !== !!(grep && input.fileOnly))
    )
      throw new ExecError("EACCES", "Unapproved search");
    if (access?.external && !identity)
      throw new ExecError(
        "READ_IDENTITY_UNSUPPORTED",
        "External search identity unavailable",
      );
    const filter =
      input.filter && remoteSearchRules(input.filter, binding.fsId, target);
    if (!filter && (input.filter || !grep || !input.fileOnly)) {
      throw new ExecError(
        "UNSUPPORTED",
        "Cannot reproduce the search filter on this target",
      );
    }
    const params = grep
      ? {
          pattern: input.pattern,
          fileOnly: input.fileOnly,
          include: input.include,
          before: input.before,
          after: input.after,
          ignoreCase: input.ignoreCase,
          firstMatchPerFile: input.firstMatchPerFile,
          fileCounts: !!input.onFileEnd,
        }
      : {
          pattern: normalizeGlobPattern(
            input.pattern,
            windows ? "win32" : "posix",
          ),
          includeIgnored: input.includeIgnored,
        };
    const controller = new AbortController();
    let stop: SearchStopReason | undefined;
    let binaryFileCount = 0;
    let restricted = filter?.restricted;
    const scan = { partial: false };
    function parse<T>(schema: z.ZodType<T>, data: unknown): T {
      const parsed = schema.safeParse(data);
      if (!parsed.success) client.protocolError("Malformed search result");
      return parsed.data;
    }
    function checkFile(file: string): void {
      const relative = path.relative(target, file);
      if (
        !path.isAbsolute(file) ||
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative) ||
        (grep && !!input.fileOnly !== (relative === ""))
      )
        client.protocolError("Invalid grep path");
    }
    function onEvent(kind: string, data: Record<string, unknown>): void {
      if (stop) return;
      // A callback may stop the scan before the executor sends its summary.
      if (data.binaryFileCount !== undefined)
        binaryFileCount = parse(count, data.binaryFileCount);
      if (data.restricted !== undefined)
        restricted = parse(z.boolean(), data.restricted) || restricted;
      if (data.partial !== undefined) {
        if (!allowPartial) client.protocolError("Unnegotiated partial search");
        scan.partial = parse(z.boolean(), data.partial) || scan.partial;
      }
      if (!grep && kind === "paths") {
        for (const relative of parse(paths, data.paths)) {
          if (
            path.parse(relative).root ||
            relative.split("/").includes("..") ||
            (windows && relative.includes("\\"))
          )
            client.protocolError("Invalid glob path");
          stop = input.onPath(relative);
          if (stop) break;
        }
      } else if (grep && kind === "matches" && !input.onFileEnd) {
        for (const match of parse(matches, data.matches)) {
          checkFile(match.path);
          stop = input.onMatch(match);
          if (stop) break;
        }
      } else if (grep && kind === "fileCounts" && input.onFileEnd) {
        for (const file of parse(fileCounts, data.fileCounts)) {
          checkFile(file.path);
          if (file.occurrences < file.lines)
            client.protocolError("Invalid match count");
          stop = input.onFileEnd(file.path, file.lines, file.occurrences);
          if (stop) break;
        }
      } else client.protocolError("Unexpected search event");
      if (stop) controller.abort();
    }
    try {
      const value = await client.request(
        grep ? "search.grep" : "search.glob",
        {
          root: access?.path ?? binding.rootFor?.(target) ?? binding.root,
          ...(identity &&
            access && {
              expectedDeviceInode: directoryReadIdentity(access, windows),
            }),
          ...(allowPartial && { allowPartial: true }),
          target,
          filter:
            identity && filter && !filter.allowSensitive
              ? { ...filter, excludedFileNames }
              : filter,
          ...params,
        },
        {
          signal: AbortSignal.any([
            input.signal,
            controller.signal,
            ...(binding.disconnected ? [binding.disconnected] : []),
          ]),
          revoked: binding.revoked,
          check: binding.check,
          onEvent,
        },
      );
      const outcome = parse(result, value);
      if (
        !!allowPartial !== (outcome.partial !== undefined) ||
        (scan.partial && !outcome.partial)
      )
        client.protocolError("Inconsistent partial search receipt");
      binding.check?.();
      input.signal.throwIfAborted();
      return {
        ...outcome,
        restricted: outcome.restricted === true || restricted === true,
        processExited: true,
        stopReason: stop ?? outcome.stopReason,
      };
    } catch (error) {
      // A later oversized record may win the race with our stop signal.
      // Preserve the host's cutoff without masking transport or I/O failures.
      if (
        stop &&
        !input.signal.aborted &&
        !binding.revoked?.aborted &&
        !binding.disconnected?.aborted &&
        error instanceof ExecError &&
        error.sent &&
        (error.code === "CANCELLED" || error.code === "LIMIT_EXCEEDED")
      ) {
        binding.check?.();
        return {
          processExited: true,
          stopReason: stop,
          binaryFileCount,
          restricted,
          partial: scan.partial,
        };
      }
      throw error;
    }
  }
  return { supportsFilter: true, grep: search, glob: search };
}
