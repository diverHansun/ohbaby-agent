// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createMockRuntime } from "../../dev/mock-runtime.js";
import { SessionScreen } from "./SessionScreen.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.replaceChildren();
});

it("offers Undo revert in a chat left empty by a first-turn rewind (rewind files W6)", async () => {
  const runtime = createMockRuntime("skill-messages");
  const client = runtime.client;
  if (!client?.rewindSession) throw new Error("mock runtime has no client");
  // As from the TUI: both turns and files go back, nothing is resent.
  await client.rewindSession({
    sessionId: "skill_session",
    promptId: "prompt_sk_u1",
    files: "restore",
    planHash: "0".repeat(64),
  });
  expect(
    runtime.store.getSnapshot().view.snapshot?.sessions[0]?.messages,
  ).toEqual([]);
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <SessionScreen
        modelSaves={new Map()}
        runtime={runtime}
        client={client}
        onOpenModelSettings={vi.fn()}
        onError={vi.fn()}
      />,
    );
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
  expect(
    container.querySelectorAll('button[aria-label="Undo revert"]'),
  ).toHaveLength(1);
});
