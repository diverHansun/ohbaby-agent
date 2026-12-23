import {
  canAbandon,
  formatDurationSeconds,
  managedElsewhere,
  taskElapsed,
  taskTrailing,
  type UiShellJobRow,
} from "ohbaby-sdk";
import { t, type StaticKey } from "../../../i18n/index.js";

const STATUS = {
  running: "panel.running",
  completed: "panel.completed",
  failed: "panel.failed",
  timed_out: "panel.timedOut",
  cancelled: "panel.cancelled",
  lost: "panel.tasks.lost",
} as const;

// Keep the SDK's ordering and emphasis. Its 'failed' group includes a
// successful command whose process cleanup could not be confirmed.
export function taskRowStatus(
  row: UiShellJobRow,
  now: number,
): ReturnType<typeof taskTrailing> {
  const trailing = taskTrailing(row, now);
  if (trailing.kind === "time") return trailing;
  if (trailing.kind === "unknown")
    return { ...trailing, text: t("panel.tasks.unknown") };
  const unconfirmed =
    row.cleanup === "unconfirmed" && row.trackingReleasedAt === null;
  return {
    ...trailing,
    text: t(unconfirmed ? "panel.tasks.unconfirmed" : STATUS[row.status]),
  };
}

export function taskStatusLine(row: UiShellJobRow, now: number): string {
  if (row.status === "lost") return t(STATUS.lost);
  const status =
    row.status === "cancelled" && row.stopReason === "user"
      ? "panel.tasks.cancelUser"
      : row.status === "cancelled" && row.stopReason === "model"
        ? "panel.tasks.cancelModel"
        : STATUS[row.status];
  const parts = [t(status)];
  if (row.status === "failed" && row.signal) parts.push(row.signal);
  else if (
    row.status === "completed" ||
    (row.status === "failed" && row.exitCode !== null)
  )
    parts.push(t("panel.tasks.exit", { code: row.exitCode ?? 0 }));
  parts.push(formatDurationSeconds(taskElapsed(row, now) / 1000));
  return parts.join(" · ");
}

const STOP_REASON: Partial<
  Record<NonNullable<UiShellJobRow["stopReason"]>, StaticKey>
> = {
  "owner-ended": "panel.tasks.ownerEnded",
  rewound: "panel.tasks.rewound",
  "output-limit": "panel.tasks.outputLimit",
  "capacity-limit": "panel.tasks.capacity",
  shutdown: "panel.tasks.shutdown",
  "session-closed": "panel.tasks.closed",
  "internal-error": "panel.tasks.internal",
};

// The SDK presents these as finished English sentences. Keep the same two
// high-priority notes for Web, using the structured reason and original IDs.
export function taskNotes(row: UiShellJobRow): readonly string[] {
  const notes: string[] = [];
  const unresolved =
    row.cleanup === "unconfirmed" && row.trackingReleasedAt === null;
  if (unresolved && row.cleanupReason)
    notes.push(
      row.cleanupReason === "native-unavailable"
        ? t("panel.tasks.native")
        : t("panel.tasks.cleanupReason", { reason: row.cleanupReason }),
    );
  if (managedElsewhere(row)) notes.push(t("panel.tasks.otherWindow"));
  if (unresolved) {
    const action = canAbandon(row)
      ? t("panel.tasks.unblock")
      : row.status !== "running" && row.managedByCurrentBackend
        ? t("panel.tasks.restart")
        : "";
    notes.push(
      [t("panel.tasks.cleanupUnknown"), action].filter(Boolean).join(" "),
    );
  }
  if (row.status === "lost") notes.push(t("panel.tasks.crash"));
  const reason = row.stopReason && STOP_REASON[row.stopReason];
  if (reason && row.status !== "running") notes.push(t(reason));
  return notes.slice(0, 2);
}
