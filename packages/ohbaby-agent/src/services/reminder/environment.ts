import type { ExecutionTarget } from "../../execution/types.js";
import { pendingRemoteWrites } from "../remote-writes.js";
import { containsOrEqualPath } from "../../sandbox/boundary.js";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  canonicalizeResourcePath,
  pathKey,
} from "../../utils/path-canonicalize.js";
import {
  sanitizeReminderLine,
  type ReminderBody,
  type ReminderContext,
  type ReminderProvider,
} from "./index.js";

/** Build a per-execution prefix without creating it (read-only roles receive the same environment). */
export function resolveSubagentHandoffDirectory(
  scratch?: string,
  executionId?: string,
): string | undefined {
  if (!scratch || !executionId) return undefined;
  // Hash lossy conversions, including Windows device names, to keep distinct IDs distinct.
  // Reserve ten bytes for "handoffs/" and the trailing separator. The hashed form
  // uses 76 portable characters plus "~", "-", and 32 hex digits.
  const portable =
    /^[a-zA-Z0-9_-]{1,110}$/u.test(executionId) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(executionId);
  const safeId = portable
    ? executionId
    : `~${executionId.slice(0, 76).replace(/[^A-Za-z0-9_-]/gu, "_")}-${createHash("sha256").update(executionId).digest("hex").slice(0, 32)}`;
  return path.join(scratch, "handoffs", safeId) + path.sep;
}

function workspaceLines(
  directory: string,
  selected?: readonly string[],
): string[] {
  const cwd = "Current working directory: " + sanitizeReminderLine(directory);
  if (!selected) return [cwd];
  const [primary, ...additional] = selected;
  if (!primary) return [cwd, "No workspace bound."];
  const current = pathKey(primary) === pathKey(directory);
  const lines = current
    ? [cwd + " (primary)"]
    : [
        cwd + " (this turn only)",
        "Primary workspace: " +
          sanitizeReminderLine(primary) +
          " (default next turn)",
      ];
  if (additional.length > 0) {
    lines.push(
      "Other selected directories:",
      ...additional.map(
        (item) => "- " + sanitizeReminderLine(item) + " (additional)",
      ),
    );
  }
  if (
    !current &&
    !selected.some((root) => containsOrEqualPath(root, directory))
  ) {
    lines.push(
      "The current working directory is outside the selected workspaces.",
    );
  }
  if (!current || additional.length > 0)
    lines.push(
      "Relative paths use the current working directory.",
      "For another workspace, use an absolute path or set Bash cwd for that call.",
    );
  return lines;
}

function remoteWriteLines(
  context: ReminderContext,
  roots: readonly ExecutionTarget[],
): string[] {
  const owner = context.sessionOwnerId ?? context.sessionId;
  const pending = pendingRemoteWrites(owner, { excludeInFlight: true });
  const active = new Set<string>();
  // A stale running part after a restart is not evidence of a live write.
  if (pending.length && context.runId) {
    for (const { info, parts } of context.fullHistory) {
      if (info.runId !== context.runId) continue;
      for (const part of parts)
        if (
          part.type === "tool" &&
          (part.state.status === "pending" || part.state.status === "running")
        )
          active.add(part.callId);
    }
  }
  return [
    "Remote files stay on the target and cannot be restored by rewind.",
    ...pending
      .filter((row) => row.runId !== context.runId || !active.has(row.callId))
      .map((row) => {
        const available = roots.some(
          (root) =>
            root.id === row.workspace &&
            root.fsId === row.fsId &&
            (root.sessionOwnerId === undefined ||
              root.sessionOwnerId === owner) &&
            !root.revoked.aborted &&
            !root.disconnected?.aborted,
        );
        const notice =
          "Unconfirmed remote write " + row.id + ". Do not replay. ";
        return (
          notice +
          (available
            ? "Check current contents via read workspace=" +
              row.workspace +
              " file_path=" +
              row.path +
              " verify_write=" +
              row.id
            : "Verification is unavailable without the original workspace.")
        );
      }),
  ];
}

const workspaceScope =
  "Use paths on the selected device. Ordinary reads can go beyond the workspace. Selected workspaces allow ordinary edits. Outside writes, sensitive access and running scripts follow the current permission level.";

export function createEnvironmentReminderProvider(
  readWorkspaces?: (
    sessionId: string,
    ownerId?: string,
  ) => Promise<readonly string[]>,
): ReminderProvider {
  return {
    type: "environment",
    kind: "snapshot",
    audience: "both",
    async collect(context): Promise<ReminderBody | undefined> {
      if (context.environment === undefined) return undefined;
      const info = context.environment;
      if (context.targets?.ssh) {
        const { targets } = context;
        const { disconnected, platform, shellPath, scratch } =
          context.targets.ssh();
        const roots = disconnected ? [] : targets.list();
        const primary = roots.find(({ id }) => id === targets.defaultId);
        const lines = [
          "SSH session. File tools and Bash run directly on the selected device. Never request a password in chat. Use the device connection dialog for credentials.",
          disconnected
            ? "Remote access is paused for this older session. Continue chatting. If the task needs the device, ask the user to restore access. Never run remote actions locally."
            : primary
              ? "Turn default workspace: " + primary.id
              : "No default workspace is available for this turn.",
          ...roots.map(({ id, root }) => "- " + id + " " + root),
          ...(!disconnected
            ? [
                "Relative paths start at the turn default. Specify a workspace ID to change the starting directory for one call.",
                workspaceScope,
              ]
            : []),
          "Platform: " + (platform ?? "unknown"),
          "Shell: " +
            (shellPath === null ? "unavailable" : (shellPath ?? "unknown")),
          "Path syntax: " +
            (!platform
              ? "unknown"
              : platform === "win32"
                ? "Windows"
                : "POSIX"),
          "Date: " + info.date,
          "Session scratch directory: " + (scratch ?? "unavailable"),
          ...remoteWriteLines(context, roots),
        ];
        const text = lines.map(sanitizeReminderLine).join("\n");
        return { key: text, text };
      }
      const selected = await readWorkspaces?.(
        context.sessionId,
        context.sessionOwnerId,
      );
      const scratch = context.sessionScratchDirectory;
      let scratchLine = "unavailable";
      let same = context.scratchIsWorkingDirectory;
      if (scratch) {
        if (same === undefined) {
          try {
            const [cwdKey, scratchKey] = await Promise.all([
              canonicalizeResourcePath(info.cwd),
              canonicalizeResourcePath(scratch),
            ]);
            same = cwdKey === scratchKey;
          } catch {
            // If identity cannot be established, keep both paths visible.
          }
        }
        scratchLine = same
          ? selected?.length
            ? "same as current working directory"
            : "same as current working directory (no workspace bound)"
          : sanitizeReminderLine(scratch);
      }
      const roots = context.targets?.list();
      const text = [
        ...(context.targets && roots
          ? [
              "Host directory: " + sanitizeReminderLine(info.cwd),
              "Use workspace IDs for file tools and Bash. Turn default: " +
                sanitizeReminderLine(context.targets.defaultId ?? "host"),
              ...roots
                .filter((t) => !t.revoked.aborted)
                .map((t) =>
                  sanitizeReminderLine(
                    "- " + t.id + " (" + t.fsId + ") " + t.root,
                  ),
                ),
              ...remoteWriteLines(context, roots).map(sanitizeReminderLine),
            ]
          : workspaceLines(
              info.cwd,
              same && !selected?.length ? undefined : selected,
            )),
        workspaceScope,
        `Platform: ${sanitizeReminderLine(info.platform)}`,
        ...(!context.isSubagent && info.osVersion
          ? [`OS version: ${sanitizeReminderLine(info.osVersion)}`]
          : []),
        `Date: ${sanitizeReminderLine(info.date)}`,
        `Git repository: ${String(info.isGitRepo)}`,
        ...(!context.targets && !info.isGitRepo && !same
          ? [
              "File changes here can't be recovered with git; rewind can only restore changes made with the edit and write tools.",
            ]
          : []),
        `Session scratch directory: ${scratchLine}`,
        ...(context.isSubagent && scratch && context.subagentHandoffDirectory
          ? [
              `Subagent handoff directory: ${sanitizeReminderLine(context.subagentHandoffDirectory)}`,
            ]
          : []),
      ].join("\n");
      return { key: text, text };
    },
  };
}
