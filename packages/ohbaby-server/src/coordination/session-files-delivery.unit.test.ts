import { FileGenerationRegistry } from "../files/generation.js";
import type { UiBackendClient, UiSessionIndexEntry } from "ohbaby-sdk";
import { expect, it, vi } from "vitest";
import { DaemonClientViewCoordinator } from "./client-view.js";
import { sessionFilesForClient } from "./session-access.js";

it.each([
  "generation",
  "root",
  "final binding",
  "no result",
  "success",
] as const)(
  "owns the undelivered file stream only during the %s check",
  async (failure) => {
    const entry = {
      id: "chat",
      title: "Chat",
      createdAt: "today",
      updatedAt: "today",
    };
    const getSessionIndex = vi
      .fn<UiBackendClient["getSessionIndex"]>()
      .mockResolvedValue([entry]);
    const views = new DaemonClientViewCoordinator();
    views.initializeClient("reader", { sessions: [] }, {});
    views.selectSession(
      "reader",
      entry.id,
      views.binding("reader", "epoch").bindingGeneration,
    );
    const bindingGeneration = views.binding(
      "reader",
      "epoch",
    ).bindingGeneration;
    const cancel = vi.fn<() => void>();
    const response = new Response(new ReadableStream({ cancel }));
    const run = vi.fn(() => Promise.resolve(response));
    const discard = vi.fn((prepared: Response) => prepared.body?.cancel());
    const isCurrent = vi.fn(() => true);
    const input = {
      backend: { getSessionIndex } as unknown as UiBackendClient,
      views,
      clientId: "reader",
      epoch: "epoch",
      query: { sessionId: entry.id, bindingGeneration, runtimeEpoch: "epoch" },
      generations: {
        current: (): string => "generation",
        whenSettled: <T>(_id: string, read: () => T | Promise<T>): Promise<T> =>
          Promise.resolve(read()),
        isCurrent,
      },
      fileGeneration: "generation",
      run,
      discard,
    };
    if (failure === "no result") {
      isCurrent.mockReturnValueOnce(false);
      await expect(sessionFilesForClient(input)).rejects.toMatchObject({
        code: "FILE_SCOPE_CHANGED",
      });
      expect(run).not.toHaveBeenCalled();
      run.mockRejectedValueOnce(new Error("open failed"));
      await expect(sessionFilesForClient(input)).rejects.toThrow("open failed");
      expect(discard).not.toHaveBeenCalled();
      return;
    }
    if (failure === "success") {
      expect(await sessionFilesForClient(input)).toBe(response);
      expect(discard).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      await response.body?.cancel();
      expect(cancel).toHaveBeenCalledTimes(1);
      return;
    }
    if (failure === "generation") {
      input.generations.isCurrent
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
    } else if (failure === "root") {
      getSessionIndex.mockResolvedValueOnce([entry]).mockResolvedValueOnce([]);
    } else {
      getSessionIndex
        .mockResolvedValueOnce([entry])
        .mockImplementationOnce(() => {
          input.views.selectSession(
            input.clientId,
            "another",
            input.query.bindingGeneration,
          );
          return Promise.resolve([entry]);
        });
    }
    const expected = {
      generation: "FILE_SCOPE_CHANGED",
      root: "PERMISSION_SCOPE_CHANGED",
      "final binding": "SESSION_SCOPE_CHANGED",
    };
    await expect(sessionFilesForClient(input)).rejects.toMatchObject({
      code: expected[failure],
    });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith(response);
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it("keeps the embedded workspace metadata paired with its generation during a Move", async () => {
  const generations = new FileGenerationRegistry();
  const views = new DaemonClientViewCoordinator();
  const session = {
    id: "session",
    title: "Chat",
    createdAt: "",
    updatedAt: "",
  };
  const rows = (directory: string): UiSessionIndexEntry[] => [
    { ...session, workspaceDirectory: directory },
  ];
  views.initializeClient(
    "reader",
    { sessions: rows("A") },
    { resumeSessionId: session.id },
  );
  const getSessionIndex = vi
    .fn<UiBackendClient["getSessionIndex"]>()
    .mockResolvedValueOnce(rows("A"))
    .mockImplementationOnce(async () => {
      const captured = rows("A");
      await generations.commit(
        session.id,
        () => Promise.resolve("B"),
        (value) => value,
      );
      return captured;
    })
    .mockResolvedValue(rows("B"));
  const run = vi.fn(
    (
      _check: () => Promise<void>,
      generation: string,
      workspace: string | null,
    ) => Promise.resolve({ generation, workspace }),
  );
  const input = {
    backend: { getSessionIndex } as unknown as UiBackendClient,
    views,
    clientId: "reader",
    epoch: "epoch",
    query: {
      sessionId: session.id,
      runtimeEpoch: "epoch",
      bindingGeneration: views.binding("reader", "epoch").bindingGeneration,
    },
    generations,
    run,
  };
  await expect(sessionFilesForClient(input)).rejects.toMatchObject({
    code: "FILE_SCOPE_CHANGED",
  });
  expect(run).not.toHaveBeenCalled();
  expect(await sessionFilesForClient(input)).toEqual({
    generation: generations.current(session.id),
    workspace: "B",
  });
});
