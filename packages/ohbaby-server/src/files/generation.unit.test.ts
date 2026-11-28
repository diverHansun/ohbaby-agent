import { expect, it } from "vitest";
import { FileGenerationRegistry } from "./generation.js";

it("orders overlapping moves and preserves the last successful Files generation", async () => {
  const generations = new FileGenerationRegistry();
  const initial = generations.current("chat");
  const started: string[] = [];
  const changes: string[] = [];
  generations.onChange((event) => {
    changes.push(event.fileGeneration);
  });
  let release!: () => void;
  const hold = new Promise<void>((done) => {
    release = done;
  });
  const first = generations.commit(
    "chat",
    async () => {
      started.push("B");
      await hold;
      return "B";
    },
    (directory) => directory,
  );
  const second = generations.commit(
    "chat",
    () => {
      started.push("A");
      return Promise.resolve("A");
    },
    (directory) => directory,
  );
  expect(started).toEqual(["B"]);
  expect(generations.isCurrent("chat", initial)).toBe(false);
  release();
  const receipts = await Promise.all([first, second]);
  expect(receipts).toEqual([
    { result: "B", fileGeneration: changes[0] },
    { result: "A", fileGeneration: changes[1] },
  ]);
  expect(started).toEqual(["B", "A"]);
  expect(new Set([initial, ...changes]).size).toBe(3);
  const current = generations.current("chat");
  await expect(
    generations.commit(
      "chat",
      () => Promise.reject(new Error("Move failed")),
      () => null,
    ),
  ).rejects.toThrow("Move failed");
  expect(generations.isCurrent("chat", current)).toBe(true);
  expect(changes).toHaveLength(2);
});
