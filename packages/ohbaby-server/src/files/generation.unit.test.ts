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
  const first = generations.commit("chat", async () => {
    started.push("B");
    await hold;
    return { workspaceDirectory: "B" };
  });
  const second = generations.commit("chat", () => {
    started.push("A");
    return Promise.resolve({ workspaceDirectory: "A" });
  });
  expect(started).toEqual(["B"]);
  expect(generations.isCurrent("chat", initial)).toBe(false);
  release();
  const receipts = await Promise.all([first, second]);
  expect(receipts).toEqual([
    { result: { workspaceDirectory: "B" }, fileGeneration: changes[0] },
    { result: { workspaceDirectory: "A" }, fileGeneration: changes[1] },
  ]);
  expect(started).toEqual(["B", "A"]);
  expect(new Set([initial, ...changes]).size).toBe(3);
  const current = generations.current("chat");
  await expect(
    generations.commit("chat", () => Promise.reject(new Error("Move failed"))),
  ).rejects.toThrow("Move failed");
  expect(generations.isCurrent("chat", current)).toBe(true);
  expect(changes).toHaveLength(2);
});

it("issues a new generation and notifies subscribers when only additional directories change", async () => {
  const registry = new FileGenerationRegistry();
  const initial = registry.current("chat");
  const notifications: unknown[] = [];
  registry.onChange((event) => {
    notifications.push(event);
  });
  const save = (
    additionalWorkspaceDirectories: string[],
  ): Promise<{ fileGeneration: string }> =>
    registry.commit("chat", () =>
      Promise.resolve({
        workspaceDirectory: "A",
        additionalWorkspaceDirectories,
        title: "not part of the event",
      }),
    );
  const added = await save(["B"]);
  const removed = await save([]);
  expect(
    new Set([initial, added.fileGeneration, removed.fileGeneration]).size,
  ).toBe(3);
  expect(notifications).toEqual([
    {
      sessionId: "chat",
      workspaceDirectory: "A",
      additionalWorkspaceDirectories: ["B"],
      fileGeneration: added.fileGeneration,
    },
    {
      sessionId: "chat",
      workspaceDirectory: "A",
      additionalWorkspaceDirectories: [],
      fileGeneration: removed.fileGeneration,
    },
  ]);
});
