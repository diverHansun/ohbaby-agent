import type { UiRunStatus } from "ohbaby-sdk";
import { describe, expect, it } from "vitest";
import type { UiRuntimeComposition } from "../ui-runtime/types.js";
import { InProcessRuntimeController } from "./runtime-controller.js";

function assertAbortPromptRunRequiresRunId(
  controller: InProcessRuntimeController,
): void {
  // @ts-expect-error Run identity is required; abort must never guess a target.
  void controller.abortPromptRun();
}

void assertAbortPromptRunRequiresRunId;
import type { NoticeDraft } from "./types.js";

function runtime(
  input: {
    readonly dispose?: () => Promise<void>;
    readonly interruptRunTree?: (
      runId: string,
      reason?: string,
    ) => Promise<void>;
  } = {},
): UiRuntimeComposition {
  return {
    getActivityReasons: (): readonly string[] => [],
    dispose: input.dispose ?? ((): Promise<void> => Promise.resolve()),
    interruptRunTree:
      input.interruptRunTree ?? ((): Promise<void> => Promise.resolve()),
  } as UiRuntimeComposition;
}

describe("InProcessRuntimeController", () => {
  it("creates the runtime lazily once", async (): Promise<void> => {
    let createCount = 0;
    const createdRuntime = runtime();
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
      createRuntime: (): Promise<UiRuntimeComposition> => {
        createCount += 1;
        return Promise.resolve(createdRuntime);
      },
      publishNotice: (): void => undefined,
      updateStatus: (): Promise<void> => Promise.resolve(),
    });

    expect(controller.getExitWork()).toBeUndefined();
    const starting = controller.getRuntime();
    expect(controller.getExitWork()?.strayCleanup).toBe(true);
    await expect(starting).resolves.toBe(createdRuntime);
    await expect(controller.getRuntime()).resolves.toBe(createdRuntime);

    expect(createCount).toBe(1);
  });

  it("keeps runtime creation failure prompt-scoped while publishing a notice", async (): Promise<void> => {
    const statuses: UiRunStatus[] = [];
    const notices: NoticeDraft[] = [];
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
      createRuntime: (): Promise<UiRuntimeComposition> =>
        Promise.reject(new Error("model missing")),
      publishNotice: (notice): void => {
        notices.push(notice);
      },
      updateStatus: (status): Promise<void> => {
        statuses.push(status);
        return Promise.resolve();
      },
    });

    await expect(controller.getRuntimeForPrompt()).rejects.toThrow(
      "model missing",
    );

    expect(statuses).toEqual([]);
    expect(notices).toEqual([
      {
        key: "runtime:model missing",
        level: "error",
        message: "model missing",
        title: "Runtime error",
      },
    ]);
  });

  it.each([undefined, "goal budget exhausted"])(
    "only aborts the local active run with reason %s",
    async (reason): Promise<void> => {
      const cancelled: { readonly reason?: string; readonly runId: string }[] =
        [];
      const cleared: string[] = [];
      const controller = new InProcessRuntimeController({
        clearPendingPermissionsForRun: (runId): Promise<void> => {
          cleared.push(runId);
          return Promise.resolve();
        },
        createRuntime: (): Promise<UiRuntimeComposition> =>
          Promise.resolve(
            runtime({
              interruptRunTree(runId, reason): Promise<void> {
                cancelled.push({ reason, runId });
                return Promise.resolve();
              },
            }),
          ),
        publishNotice: (): void => undefined,
        updateStatus: (): Promise<void> => Promise.resolve(),
      });
      controller.setActiveRunId("run_active", "session_1");

      await expect(controller.abortPromptRun("run_other")).resolves.toBe(false);
      await expect(
        controller.abortPromptRun("run_active", reason),
      ).resolves.toBe(true);

      expect(cancelled).toEqual([
        { reason: reason ?? "user-stop", runId: "run_active" },
      ]);
      expect(cleared).toEqual(["run_active"]);
    },
  );

  it("tracks and aborts active runs independently by session", async () => {
    const cancelled: string[] = [];
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
      createRuntime: (): Promise<UiRuntimeComposition> =>
        Promise.resolve(
          runtime({
            interruptRunTree(runId): Promise<void> {
              cancelled.push(runId);
              return Promise.resolve();
            },
          }),
        ),
      publishNotice: (): void => undefined,
      updateStatus: (): Promise<void> => Promise.resolve(),
    });
    controller.setActiveRunId("run_1", "session_1");
    controller.setActiveRunId("run_2", "session_2");

    expect(controller.getActiveRunId()).toBeUndefined();
    expect(controller.getActiveRunId("session_1")).toBe("run_1");
    await expect(controller.abortPromptRun("run_2")).resolves.toBe(true);
    expect(cancelled).toEqual(["run_2"]);
  });

  it("rejects a real interrupt failure while still clearing pending permissions", async () => {
    const cleared: string[] = [];
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun(runId): Promise<void> {
        cleared.push(runId);
        return Promise.resolve();
      },
      createRuntime: (): Promise<UiRuntimeComposition> =>
        Promise.resolve(
          runtime({
            interruptRunTree(): Promise<void> {
              return Promise.reject(new Error("interrupt transport failed"));
            },
          }),
        ),
      publishNotice: (): void => undefined,
      updateStatus: (): Promise<void> => Promise.resolve(),
    });
    controller.setActiveRunId("run_active", "session_1");

    await expect(controller.abortPromptRun("run_active")).rejects.toThrow(
      "interrupt transport failed",
    );
    expect(cleared).toEqual(["run_active"]);
  });

  it("disposes the old runtime before creating a replacement", async (): Promise<void> => {
    const disposed: string[] = [];
    let createCount = 0;
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
      createRuntime: (): Promise<UiRuntimeComposition> => {
        createCount += 1;
        const id = `runtime_${String(createCount)}`;
        return Promise.resolve(
          runtime({
            dispose(): Promise<void> {
              disposed.push(id);
              return Promise.resolve();
            },
          }),
        );
      },
      publishNotice: (): void => undefined,
      updateStatus: (): Promise<void> => Promise.resolve(),
    });

    const first = await controller.getRuntime();
    await controller.resetRuntime();
    const second = await controller.getRuntime();

    expect(first).not.toBe(second);
    expect(disposed).toEqual(["runtime_1"]);
    expect(createCount).toBe(2);
  });

  it("blocks replacement creation until the old runtime finishes disposing", async (): Promise<void> => {
    let finishDispose!: () => void;
    const disposing = new Promise<void>((resolve) => {
      finishDispose = resolve;
    });
    let createCount = 0;
    const controller = new InProcessRuntimeController({
      clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
      createRuntime: (): Promise<UiRuntimeComposition> => {
        createCount += 1;
        return Promise.resolve(
          runtime({
            dispose: () => (createCount === 1 ? disposing : Promise.resolve()),
          }),
        );
      },
      publishNotice: (): void => undefined,
      updateStatus: (): Promise<void> => Promise.resolve(),
    });

    await controller.getRuntime();
    const reset = controller.resetRuntime();
    const replacement = controller.getRuntime();
    await Promise.resolve();

    expect(createCount).toBe(1);
    finishDispose();
    await reset;
    await replacement;
    expect(createCount).toBe(2);
  });
});

it("admits another session after model-only edits without rebuilding an active runtime", async () => {
  let model = "before";
  let creations = 0;
  const controller = new InProcessRuntimeController({
    clearPendingPermissionsForRun: (): Promise<void> => Promise.resolve(),
    getConfigVersion: (): Promise<
      import("../../config/llm/config-coordination.js").SettingsConfigVersions
    > =>
      Promise.resolve({
        model,
        env: "same",
        search: "same",
        history: "same",
        mcp: "same",
        agents: "same",
        skills: "same",
      }),
    createRuntime: (): Promise<UiRuntimeComposition> => {
      creations++;
      return Promise.resolve(runtime());
    },
    publishNotice: (): void => undefined,
    updateStatus: (): Promise<void> => Promise.resolve(),
  });
  const first = await controller.acquireRuntime();
  model = "after";
  try {
    const second = await controller.acquireRuntime();
    expect(second.runtime).toBe(first.runtime);
    expect(creations).toBe(1);
    second.release();
  } finally {
    first.release();
    await controller.resetRuntime();
  }
});
