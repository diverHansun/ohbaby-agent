import { expect, it } from "vitest";
import type { FilePlan } from "../../services/file-history/restore.js";
import { approveRestorePlan } from "./restore-plan.js";

const env: FilePlan["items"][number] = {
  path: "/repo/.env",
  sessionId: "a",
  sensitive: [{ reason: "ssh-key-dir", basis: "original", path: "/repo/.env" }],
  version: ["dev", "inode", "1", "2", "3"],
  target: "original",
  expected: "after",
  current: "after",
};
const created: FilePlan["items"][number] = {
  path: "/repo/new.txt",
  sessionId: "a",
  sensitive: [],
  version: ["dev", "inode", "4", "5", "6"],
  target: null,
  expected: "new",
  current: "new",
};

it("T16 approves the planned sensitive restore and delete without a prompt", () => {
  const approved = approveRestorePlan([env, created]);
  for (const phase of ["execute", "compensate"] as const) {
    expect(approved(env, phase)).toBe(true);
    expect(approved(created, phase)).toBe(true);
  }
});

it("refuses entries that were not planned or changed after planning", () => {
  const unavailable = {
    ...env,
    path: "/repo/gone",
    unavailable: "no-backup" as const,
  };
  const approved = approveRestorePlan([env, created, unavailable]);
  expect(approved(unavailable, "execute")).toBe(false);
  // A copy is not the planned entry, even with the same fields.
  expect(approved({ ...env }, "execute")).toBe(false);
  for (const change of [
    { target: null },
    { path: "/repo/.env.local" },
    { version: ["other", "inode", "1", "2", "3"] },
    { sensitive: [] },
  ] as const) {
    const item = { ...env };
    const approval = approveRestorePlan([item]);
    Object.assign(item, change);
    expect(approval(item, "execute")).toBe(false);
  }
});
