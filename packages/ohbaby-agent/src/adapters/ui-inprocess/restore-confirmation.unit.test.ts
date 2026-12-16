import { createBus } from "../../bus/index.js";
import { admit, restoreAccess } from "../../permission/evaluator.js";
import { createPermissionState } from "../../permission/state.js";
import { expect, it } from "vitest";
import {
  RestoreConfirmations,
  type RestorePlan,
} from "./restore-confirmation.js";

const plan: RestorePlan = {
  sessionId: "a",
  direction: "rewind",
  revision: 1,
  history: { promptId: "p", fileIds: [1] },
  items: [
    {
      path: "/repo/.env",
      sessionId: "a",
      sensitive: [
        { reason: "ssh-key-dir", basis: "original", path: "/repo/.env" },
      ],
      version: ["dev", "inode", "1", "2", "3"],
      target: "original",
      expected: "after",
      current: "after",
    },
  ],
};

it.each(["rewind", "undo"] as const)(
  "requires a single explicit confirmation for sensitive %s operations",
  (direction) => {
    const confirmations = new RestoreConfirmations();
    const input = { ...plan, direction };
    const preview = confirmations.preview(input);
    expect(preview.sensitiveAccess).toEqual([
      { path: "/repo/.env", operations: ["read", "overwrite"] },
    ]);
    expect(preview.directDeletes).toEqual([]);
    expect(preview.conditionalDeletes).toEqual([]);
    const answer = { planHash: preview.planHash, confirmed: true as const };
    for (const attempt of [
      {},
      { planHash: preview.planHash },
      { confirmed: true as const },
    ])
      expect(() => {
        confirmations.consume(input, attempt);
      }).toThrow(
        expect.objectContaining({
          code: "REWIND_CONFIRMATION_REQUIRED",
        }) as Error,
      );
    expect(() => {
      new RestoreConfirmations().consume(input, answer);
    }).toThrow();
    for (const changed of [
      { sessionId: "b" },
      {
        direction:
          direction === "rewind" ? ("undo" as const) : ("rewind" as const),
      },
      { revision: 2 },
      { history: { promptId: "other" } },
      { items: [{ ...plan.items[0], target: null }] },
      { items: [{ ...plan.items[0], path: "/repo/.env.local" }] },
      {
        items: [
          {
            ...plan.items[0],
            version: [
              "other",
              "inode",
              "1",
              "2",
              "3",
            ] as (typeof plan.items)[number]["version"],
          },
        ],
      },
    ]) {
      expect(() => {
        confirmations.consume({ ...input, ...changed }, answer);
      }).toThrow();
    }
    const current = confirmations.preview(input);
    expect(() => {
      confirmations.consume(input, answer);
    }).toThrow();
    const fresh = { ...answer, planHash: current.planHash };
    confirmations.consume(input, fresh);
    expect(() => {
      confirmations.consume(input, fresh);
    }).toThrow();
  },
);

it.each(["default", "auto-review", "full-access"] as const)(
  "T16 keeps direct and conditional deletes separate under %s even when workspace access is allowed",
  (level) => {
    const store = createPermissionState({ bus: createBus() });
    const admission = admit(store, plan.sessionId, level);
    store.setLevel(admission.level);
    const direct = { ...plan.items[0], target: null };
    const create = {
      ...plan.items[0],
      path: "/repo/report.txt",
      current: null,
      version: undefined,
      sensitive: [],
    };
    const mixed = { ...plan, items: [direct, create] };
    const before = store.toSnapshot(plan.sessionId);
    for (const item of mixed.items)
      expect(restoreAccess(store, plan.sessionId, item.path, false)).toBe(
        "inside",
      );
    const confirmations = new RestoreConfirmations();
    const preview = confirmations.preview(mixed);
    expect(preview.sensitiveAccess).toEqual([
      { path: direct.path, operations: ["read", "delete"] },
    ]);
    expect(preview.directDeletes).toEqual([
      { path: direct.path, sensitive: true },
    ]);
    expect(preview.conditionalDeletes).toEqual([
      { path: create.path, sensitive: false, condition: "restore_failed" },
    ]);
    const { planHash } = preview;
    expect(() => confirmations.consume(mixed, { planHash })).toThrow();
    const approved = confirmations.consume(mixed, {
      planHash,
      confirmed: true,
    });
    expect(approved(direct, "execute")).toBe(true);
    expect(approved(create, "compensate")).toBe(true);
    expect(approved({ ...direct, path: create.path }, "execute")).toBe(false);
    expect(approved({ ...create, path: direct.path }, "compensate")).toBe(
      false,
    );
    create.path = "/repo/other.txt";
    expect(approved(create, "compensate")).toBe(false);
    expect(store.toSnapshot(plan.sessionId)).toEqual(before);
  },
);

it("keeps simultaneous Rewind and Undo previews independent and clears both on session deletion", () => {
  const confirmations = new RestoreConfirmations();
  const reverse = { ...plan, direction: "undo" as const };
  const preview = (
    input: RestorePlan,
  ): { planHash: string; confirmed: true } => ({
    planHash: confirmations.preview(input).planHash,
    confirmed: true,
  });
  const rewind = preview(plan);
  const undo = preview(reverse);
  expect(() => confirmations.consume(plan, undo)).toThrow();
  const approved = confirmations.consume(plan, rewind);
  expect(approved(plan.items[0], "execute")).toBe(true);
  expect(approved({ ...plan.items[0], target: null }, "execute")).toBe(false);
  expect(
    confirmations.consume(reverse, undo)(reverse.items[0], "execute"),
  ).toBe(true);
  const next = preview(plan);
  const other = preview(reverse);
  confirmations.clear(plan.sessionId);
  expect(() => confirmations.consume(plan, next)).toThrow();
  expect(() => confirmations.consume(reverse, other)).toThrow();
});
