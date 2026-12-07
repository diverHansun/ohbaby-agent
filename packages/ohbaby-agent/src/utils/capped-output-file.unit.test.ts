import { expect, it } from "vitest";
import {
  legacyOutputFileNotice,
  outputFileNotice,
  type OutputFileSnapshot,
} from "./capped-output-file.js";

const base = { path: "result.txt", sizeBytes: 12 };
const search =
  "Search the saved portion with grep(pattern, path) or page with read(file_path, offset, limit).";
const cases: [OutputFileSnapshot, string, string][] = [
  [
    { ...base, status: "full" },
    "Full output (12 bytes) saved to result.txt. Search with grep(pattern, path), then page with read(file_path, offset, limit).",
    "Full output (12 bytes) saved to result.txt. Use read or grep to inspect it.",
  ],
  [
    { ...base, status: "in-progress" },
    "Output so far (12 bytes) is in result.txt, and capture is still running. Search with grep(pattern, path) or page with read(file_path, offset, limit), then re-check once it finishes.",
    "Output captured so far: result.txt. Capture is still in progress; the file is incomplete.",
  ],
  [
    { ...base, status: "partial", reason: "size-limit" },
    "Partial output (12 bytes) saved to result.txt; only the first 10 MiB were kept, and output past 10 MiB is not in this file. " +
      search,
    "Partial output saved to result.txt (only the first 10 MiB were saved; output beyond 10 MiB is not in this file). Use read or grep to inspect it.",
  ],
  [
    { ...base, status: "partial", reason: "source-truncated" },
    "Partial output (12 bytes) saved to result.txt; only the tool's truncated preview was available, not the full output. " +
      search,
    "Partial output saved to result.txt (only the tool's truncated preview was available). Use read or grep to inspect it.",
  ],
  [
    { ...base, status: "partial", reason: "stdio-incomplete" },
    "Partial output (12 bytes) saved to result.txt; stdio capture ended early, so later output may be missing. " +
      search,
    "Partial output saved to result.txt (stdio capture is incomplete). Use read or grep to inspect it.",
  ],
  [
    { status: "unavailable" },
    "Full output could not be saved. Only the displayed output above is available; do not try to read an output file for this call.",
    "Full output could not be saved; only the displayed output is available.",
  ],
];
it.each(cases)(
  "formats the current and historical receipt for %j",
  (file, current, legacy) => {
    expect(outputFileNotice(file)).toBe(current);
    expect(legacyOutputFileNotice(file)).toBe(legacy);
  },
);
