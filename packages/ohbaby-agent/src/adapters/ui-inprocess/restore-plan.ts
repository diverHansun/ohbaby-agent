import type {
  applyFilePlan,
  FilePlan,
} from "../../services/file-history/restore.js";

type Item = FilePlan["items"][number];
type Approval = NonNullable<Parameters<typeof applyFilePlan>[5]>;

function identity(item: Readonly<Item>): string {
  return JSON.stringify([item.path, item.version, item.target, item.sensitive]);
}

/**
 * Rewind and Undo keep their light confirmation: starting the restore is the
 * user's approval, with no extra list to confirm (owner decision 2026-12-16).
 * The approval covers exactly the planned entries. An entry whose path,
 * version, backup target or sensitivity changed after planning is refused,
 * and `applyFilePlan` still verifies every target inside the lock before the
 * first write and checks write-back identity before compensating.
 */
export function approveRestorePlan(items: readonly Item[]): Approval {
  const approved = new Map(
    items
      .filter((item) => !item.unavailable)
      .map((item) => [item, identity(item)]),
  );
  return (item) => approved.get(item) === identity(item);
}
