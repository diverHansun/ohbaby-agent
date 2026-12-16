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
