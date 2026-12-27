import type { UiToolResult, UiToolResultDetails } from "ohbaby-sdk";

export function projectSshCode(
  metadata?: Record<string, unknown>,
): UiToolResult["sshCode"] {
  if (metadata?.uiToolSource !== "builtin") return undefined;
  const code = metadata.sshCode;
  return code === "DISCONNECTED" ||
    code === "PASSWORD_REQUIRED" ||
    code === "PASSWORD_REJECTED"
    ? code
    : undefined;
}

// Execution source is supplied by the scheduler, never by a tool's metadata.
// Legacy records lack this marker and intentionally retain their raw fallback.
export function projectToolResultDetails(
  name: string | undefined,
  metadata: Record<string, unknown> | undefined,
  status: string,
): UiToolResultDetails | undefined {
  if (metadata?.uiToolSource !== "builtin") return undefined;
  const bool = (key: string): boolean | undefined =>
    typeof metadata[key] === "boolean" ? metadata[key] : undefined;
  const integer = (key: string, min = 0): number | undefined => {
    const value = metadata[key];
    return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= min
      ? value
      : undefined;
  };
  const text = (key: string, max = 32768): string | undefined =>
    typeof metadata[key] === "string" && Buffer.byteLength(metadata[key]) <= max
      ? metadata[key]
      : undefined;
  if (name === "write" || name === "edit") {
    // Failed execution must not advertise a simulated change as committed.
    if (status !== "success" && status !== "completed") return undefined;
    return {
      kind: "mutation",
      diff: bool("diffOmitted") === false ? text("diff") : undefined,
      diffOmissionReason:
        bool("diffOmitted") === true
          ? (text("diffOmissionReason", 1024) ?? "preview unavailable")
          : undefined,
      created: bool("created"),
      dryRun: bool("dryRun"),
    };
  }
  if (name === "read")
    return {
      kind: "read",
      startLine: integer("startLine", 1),
      shownLineCount: integer("shownLineCount"),
      hasMore: bool("hasMore"),
    };
  if (name === "glob" || name === "grep" || name === "list") {
    const matches = name === "grep" && metadata.matchCount !== undefined;
    return {
      kind: "search",
      unit: matches ? "matches" : "files",
      // Directory listings include folders. Do not label their total as files.
      count:
        name === "list" ? undefined : integer(matches ? "matchCount" : "count"),
      scanComplete: bool("scanComplete"),
      displayLimited: bool("displayLimited"),
    };
  }
  if (name === "bash") {
    const shellStatus = text("status", 32);
    const knownStatus =
      shellStatus === "running" ||
      shellStatus === "completed" ||
      shellStatus === "failed" ||
      shellStatus === "timed_out" ||
      shellStatus === "cancelled" ||
      shellStatus === "lost"
        ? shellStatus
        : undefined;
    return {
      kind: "bash",
      mode:
        metadata.mode === "foreground" || metadata.mode === "background"
          ? metadata.mode
          : undefined,
      exitCode: integer("exitCode", -2147483648),
      jobId: text("jobId", 256),
      status: knownStatus,
      stopReason: text("stopReason", 64),
      cleanup:
        metadata.cleanup === "in-progress" ||
        metadata.cleanup === "confirmed" ||
        metadata.cleanup === "unconfirmed"
          ? metadata.cleanup
          : undefined,
      outputTruncated: bool("truncated"),
    };
  }
  return undefined;
}
