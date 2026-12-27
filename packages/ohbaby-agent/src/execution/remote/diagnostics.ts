import { ExecError } from "./protocol.js";

const snapshotReasons = {
  TIMEOUT: "The snapshot read timed out.",
  UNSUPPORTED: "This snapshot requires an upgraded executor.",
  VERSION_CONFLICT:
    "The snapshot target changed. Read it again for a new sample.",
};

export class SnapshotError extends ExecError {
  constructor(code: keyof typeof snapshotReasons, sent = false) {
    super(
      code,
      code === "UNSUPPORTED" && sent
        ? "This target does not support snapshots."
        : snapshotReasons[code],
      sent,
    );
  }
}

/** A journal match can outlive a failed check of the file's current state. */
export class WriteVerificationError extends Error {
  constructor(cause: ExecError, prior: string) {
    super(
      prior +
        " Current contents could not be verified. Do not replay the write.",
      { cause },
    );
  }
}

// Only these codes have public wording. A peer can put arbitrary text in
// every string field, including code, path and syscall.
const reasons = new Map([
  ["ENOENT", "The remote path was not found."],
  ["ENOTDIR", "The remote path is not a directory."],
  ["EISDIR", "The remote path is a directory."],
  ["EEXIST", "The remote target already exists."],
  ["ELOOP", "The remote path contains a symbolic link loop."],
  ["ENOSPC", "There is no space left on the remote filesystem."],
  ["EROFS", "The remote filesystem is read-only."],
  ["EIO", "Remote I/O failed."],
  ["EINVAL", "The remote request was invalid."],
  [
    "VERSION_CONFLICT",
    "The remote file changed. Read it again before editing.",
  ],
  [
    "READ_IDENTITY_UNSUPPORTED",
    "This executor cannot verify the identity of a search or directory outside the workspace (fs.readIdentity).",
  ],
  [
    "PARENT_IDENTITY_UNSUPPORTED",
    "Upgrade the executor to write across workspaces (fs.parentIdentity).",
  ],
  [
    "PARENT_IDENTITY_UNAVAILABLE",
    "Cannot verify this Windows parent directory. Cross-workspace writes require a local NTFS volume.",
  ],
  ["UNSUPPORTED", "The executor does not support this operation."],
  ["LIMIT_EXCEEDED", "The remote request exceeded an execution limit."],
  ["BUSY", "The remote resource or executor is busy."],
  ["SPAWN_ERROR", "The remote command could not start."],
  ["STAGE_CLEANUP_UNCONFIRMED", "The remote upload stopped."],
  ["CANCELLED", "The remote request was cancelled."],
  ["DISCONNECTED", "The connection to the remote executor closed."],
  ["TIMEOUT", "The remote executor stopped responding."],
  ["PROTOCOL_ERROR", "The remote executor returned an invalid response."],
]);

/** Never infer the outcome of a whole tool from a single request's sent flag. */
export function remoteFailure(
  error: unknown,
  workspace: string,
  tool: string,
  stage: "workspace" | "preflight" | "execution" | "launch",
): string {
  const cause = error instanceof ExecError ? error : undefined;
  const code = cause?.code;
  let reason = code && reasons.get(code);
  if (cause instanceof SnapshotError) reason = cause.message;
  else if (
    code === "VERSION_CONFLICT" &&
    ["read", "view_image", "list", "glob", "grep"].includes(tool)
  )
    reason =
      tool === "read"
        ? "The remote target changed. Read it again without a cursor."
        : "The remote target changed. Retry the operation.";
  if (!cause && stage === "workspace") reason = "The workspace is unavailable.";
  if (code === "EACCES") {
    const target =
      stage === "workspace" ? "this workspace" : "the requested resource";
    if (!cause?.sent)
      reason = "The host blocked access outside the permitted workspace scope.";
    else if (cause.origin === "os")
      reason = "The remote account cannot access " + target + ".";
    else if (cause.origin === "constraint")
      reason = "The remote target is outside the allowed scope or has changed.";
    else reason = "Access to " + target + " was denied.";
  }
  const label = tool.charAt(0).toUpperCase() + tool.slice(1);
  const context = ["Workspace " + workspace, label, reason && code]
    .filter(Boolean)
    .join(" · ");
  const detail = {
    workspace:
      "The workspace check failed. The requested operation did not run. Check the selected workspace.",
    preflight:
      "Preflight failed. The requested operation did not run. Check the target.",
    execution: cause?.outcomeUnknown
      ? "No final receipt was received."
      : "The operation failed during execution.",
    launch: "The command could not start.",
  }[stage];
  return (
    (reason ?? "The remote request failed.") + "\n" + context + ". " + detail
  );
}
