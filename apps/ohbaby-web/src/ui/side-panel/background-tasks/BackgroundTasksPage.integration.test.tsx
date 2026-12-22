// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { UiBackendClient } from "ohbaby-sdk";
import { createMockRuntime } from "../../../dev/mock-runtime.js";
import { OhbabyWebApp } from "../../App.js";
import { STOP_REQUEST_TIMEOUT_MS } from "../../shared/stop-request.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of mounted.splice(0)) cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

type StopInput = Parameters<NonNullable<UiBackendClient["stopShellJob"]>>[0];

/** A stop that never answers: like fetch, it fails once its timeout fires. */
function unanswered(input: StopInput): Promise<never> {
  return new Promise((_resolve, reject) => {
    input.signal?.addEventListener("abort", () => {
      reject(new DOMException("signal timed out", "TimeoutError"));
    });
  });
}

/** Takes over the next `AbortSignal.timeout`; the test decides when it fires. */
function controlTimeout(): {
  readonly spy: MockInstance<(milliseconds: number) => AbortSignal>;
  readonly fire: () => Promise<void>;
} {
  const timeout = new AbortController();
  const spy = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(timeout.signal);
  return {
    spy,
    fire: async (): Promise<void> => {
      await act(async () => {
        timeout.abort();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
  };
}

/** Lets the mock's timers and React settle until `check` passes. */
async function until(check: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error("timed out waiting");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function mount(
  scenario: string,
  refusal?: { readonly operation: "output" | "stop"; readonly code: string },
  overrides: Partial<UiBackendClient> = {},
): Promise<{
  readonly element: HTMLElement;
  readonly stop: ReturnType<typeof vi.fn>;
}> {
  const runtime = createMockRuntime(scenario);
  const base = runtime.client;
  if (!base) throw new Error("Missing mock client");
  const stop = vi.fn(
    (input: Parameters<NonNullable<UiBackendClient["stopShellJob"]>>[0]) =>
      refusal?.operation === "stop"
        ? Promise.reject(
            Object.assign(new Error(refusal.code), { code: refusal.code }),
          )
        : base.stopShellJob?.(input),
  );
  const client = new Proxy(base, {
    get: (target, property, receiver): unknown => {
      if (property in overrides) return Reflect.get(overrides, property);
      if (property === "stopShellJob") return stop;
      if (property === "getShellJobOutput" && refusal?.operation === "output")
        return (): Promise<never> =>
          Promise.reject(
            Object.assign(new Error(refusal.code), { code: refusal.code }),
          );
      return Reflect.get(target, property, receiver);
    },
  });
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => {
    root.render(<OhbabyWebApp runtime={{ ...runtime, client }} />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  mounted.push(() => {
    act(() => {
      root.unmount();
    });
    element.remove();
  });
  return { element, stop };
}

function button(
  scope: ParentNode,
  text: string,
): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find(
    (item) =>
      item.getAttribute("aria-label") === text ||
      item.textContent.trim() === text,
  );
}

async function click(target: HTMLElement | undefined): Promise<void> {
  if (!target) throw new Error("missing button");
  await act(async () => {
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openTasksPage(element: HTMLElement): Promise<void> {
  await until(() => button(element, "Open side panel") !== undefined);
  await click(button(element, "Open side panel"));
  await until(() =>
    [...element.querySelectorAll(".ohb-side-panel-launcher button")].some(
      (item) => item.textContent.includes("Background tasks"),
    ),
  );
  await click(
    [
      ...element.querySelectorAll<HTMLButtonElement>(
        ".ohb-side-panel-launcher button",
      ),
    ].find((item) => item.textContent.includes("Background tasks")),
  );
  await until(() => element.querySelector(".ohb-bgtask-row") !== null);
}

function rowFor(element: HTMLElement, title: string): HTMLElement {
  const row = [
    ...element.querySelectorAll<HTMLElement>(".ohb-bgtask-row"),
  ].find(
    (item) =>
      item.querySelector(".ohb-bgtask-row-title")?.textContent === title,
  );
  if (!row) throw new Error(`missing row ${title}`);
  return row;
}

describe("Background tasks page", () => {
  it("leaves a released background detail that was opened outside the loaded list", async () => {
    const base = createMockRuntime("bg-chat").client;
    if (!base?.getShellJobOutput || !base.listShellJobs)
      throw new Error("Missing mock task readers");
    const readOutput = base.getShellJobOutput.bind(base);
    const readList = base.listShellJobs.bind(base);
    let released = false;
    const output = vi.fn(
      async (
        input: Parameters<NonNullable<UiBackendClient["getShellJobOutput"]>>[0],
      ) => {
        const result = await readOutput(input);
        return {
          ...result,
          job: {
            ...result.job,
            status: "completed" as const,
            resultReadyAt: 1,
            cleanup: "unconfirmed" as const,
            managedByCurrentBackend: false,
            canStop: false,
            trackingReleasedAt: released ? 2 : null,
          },
        };
      },
    );
    const { element } = await mount("bg-chat", undefined, {
      getShellJobOutput: output,
      listShellJobs: async (input) => {
        const page = await readList(input);
        return { ...page, rows: [], hasMore: false };
      },
      abandonShellJob: async (input) => {
        released = true;
        const result = await output(input);
        return { ...result, trackingReleasedAt: 2 };
      },
    });
    await until(
      () =>
        element.querySelector('[aria-label="Open background task"]') !== null,
    );
    await click(
      element.querySelector<HTMLButtonElement>(
        '[aria-label="Open background task"]',
      ) ?? undefined,
    );
    await until(
      () => button(element, "Stop tracking Dev server") !== undefined,
    );
    expect(element.querySelectorAll(".ohb-bgtask-row")).toHaveLength(0);
    await click(button(element, "Stop tracking Dev server"));
    await click(button(element, "Confirm: stop tracking Dev server"));
    await until(() => element.querySelector(".ohb-bgtask-detail") === null);
    expect(released).toBe(true);
    expect(button(element, "Stop tracking Dev server")).toBeUndefined();
  });

  it("keeps task results out of the chat and opens a task from its bash card", async () => {
    const { element } = await mount("bg-chat");
    await until(() => element.textContent.includes("The build failed"));
    // The woken reply shows; the result message that woke it does not (D6).
    expect(element.textContent).not.toContain("Background task job_build");
    const entries = element.querySelectorAll(
      '[aria-label="Open background task"]',
    );
    // Two background bash cards; the foreground `git status` has no line.
    expect(entries).toHaveLength(2);
    const entry = entries[0] as HTMLButtonElement;
    entry.focus();
    await click(entry);
    await until(() => element.querySelector(".ohb-bgtask-detail h2") !== null);
    expect(element.querySelector(".ohb-bgtask-detail h2")?.textContent).toBe(
      "Dev server",
    );
    // Opened from the chat, focus stays in the chat (04 §3).
    expect(document.activeElement).toBe(entry);
    await until(() =>
      (
        element.querySelector(".ohb-bgtask-output-text")?.textContent ?? ""
      ).includes("VITE"),
    );
    // The command heads the output block, coloured like the approval card
    // and out of the header (improve-2 B4, B5).
    const command = element.querySelector(".ohb-bgtask-command-text");
    expect(command?.textContent).toBe(
      "$ pnpm --filter ohbaby-web exec vite --port 5173",
    );
    expect(command?.querySelector(".ohb-sh-command")?.textContent).toBe("pnpm");
    expect(
      element.querySelector(".ohb-bgtask-detail-meta")?.textContent,
    ).not.toContain("vite");
    expect(button(element, "Copy command")).toBeDefined();
  });

  it("groups tasks and cancels one with a single request, settled by the backend", async () => {
    const { element, stop } = await mount("bg-running");
    await openTasksPage(element);
    const titles = [...element.querySelectorAll(".ohb-bgtask-group h3")].map(
      (heading) => heading.textContent,
    );
    // A just-ended foreground command stays out; one whose cleanup is
    // unconfirmed is listed, because it blocks file tools (Windows D14).
    expect(titles).toEqual(["Running2", "Done4"]);
    const list = element.querySelector(".ohb-bgtask-list")?.textContent ?? "";
    expect(list).not.toContain("git status --short");
    expect(list).toContain("sleep 600");
    // Failed and unconfirmed rows carry a red word, a cancelled one a grey
    // word (improve-2 B3); others show a quiet time.
    expect(rowFor(element, "Build").textContent).toContain("Failed");
    expect(
      rowFor(element, "Type check").querySelector(".ohb-bgtask-row-trailing")
        ?.textContent,
    ).toBe("Cancelled");
    expect(rowFor(element, "sleep 600").textContent).toContain("Unconfirmed");
    expect(
      element.querySelectorAll(".ohb-bgtask-row-trailing.is-failed"),
    ).toHaveLength(2);
    // No filter without subagent tasks.
    expect(element.querySelector(".ohb-bgtask-toolbar")).toBeNull();

    const cancel = rowFor(
      element,
      "Watch tests",
    ).querySelector<HTMLButtonElement>(".ohb-bgtask-cancel");
    if (!cancel) throw new Error("missing Cancel");
    await click(cancel);
    await click(cancel);
    await click(cancel);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(cancel.disabled).toBe(true);
    expect(cancel.getAttribute("aria-label")).toBe("Cancelling Watch tests");
    // Cancelling does not open the detail.
    expect(element.querySelector(".ohb-bgtask-detail")).toBeNull();
    await until(() =>
      [...element.querySelectorAll(".ohb-bgtask-group h3")].some(
        (heading) => heading.textContent === "Done5",
      ),
    );
    expect(
      rowFor(element, "Watch tests").querySelector(".ohb-bgtask-cancel"),
    ).toBeNull();
    expect(rowFor(element, "Watch tests").textContent).not.toContain("Failed");
  });

  it("gives Cancel back with a notice when the stop gets no answer", async () => {
    const timeout = controlTimeout();
    const { element, stop } = await mount("bg-running");
    await openTasksPage(element);
    stop.mockImplementationOnce(unanswered);
    await click(button(element, "Cancel Watch tests"));
    expect(timeout.spy).toHaveBeenCalledWith(STOP_REQUEST_TIMEOUT_MS);
    expect(button(element, "Cancelling Watch tests")?.disabled).toBe(true);

    await timeout.fire();
    expect(element.querySelector('[role="alert"]')?.textContent).toBe(
      "System didn't respond to Cancel. Try again.",
    );
    const cancel = button(element, "Cancel Watch tests");
    expect(cancel?.disabled).toBe(false);

    // Trying again sends a new request and clears the notice.
    await click(cancel);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(element.querySelector('[role="alert"]')).toBeNull();
    await until(() =>
      [...element.querySelectorAll(".ohb-bgtask-group h3")].some(
        (heading) => heading.textContent === "Done5",
      ),
    );
  });

  it("says nothing when the list saw the task end before the stop timed out", async () => {
    const timeout = controlTimeout();
    const { element, stop } = await mount("bg-running");
    await openTasksPage(element);
    const backend = stop.getMockImplementation();
    if (!backend) throw new Error("missing stop");
    // The backend stops the task, but its answer never comes back.
    stop.mockImplementationOnce(async (input: StopInput) => {
      await backend(input);
      return unanswered(input);
    });
    await click(button(element, "Cancel Watch tests"));
    await until(() =>
      [...element.querySelectorAll(".ohb-bgtask-group h3")].some(
        (heading) => heading.textContent === "Done5",
      ),
    );

    await timeout.fire();
    expect(element.querySelector('[role="alert"]')).toBeNull();
  });

  it("shows nothing for a chat that only ran foreground commands", async () => {
    const { element } = await mount("bg-none");
    await until(() => button(element, "Open side panel") !== undefined);
    await click(button(element, "Open side panel"));
    await until(
      () => element.querySelector(".ohb-side-panel-launcher") !== null,
    );
    // Let the probe answer before asserting the absence.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(
      element.querySelector(".ohb-side-panel-launcher")?.textContent,
    ).not.toContain("Background tasks");
    expect(
      element.querySelectorAll('[aria-label="Open background task"]'),
    ).toHaveLength(0);
  });

  it("lists unconfirmed foreground commands and releases only those an exited ohbaby left", async () => {
    const { element } = await mount("bg-unconfirmed");
    await openTasksPage(element);
    // Nothing runs, so only Done shows; an empty group is left out (improve-2 B1).
    expect(
      [...element.querySelectorAll(".ohb-bgtask-group h3")].map(
        (heading) => heading.textContent,
      ),
    ).toEqual(["Done2"]);
    expect(
      element.querySelector(".ohb-bgtask-list")?.textContent,
    ).not.toContain("None");
    await click(
      rowFor(element, "npm run dev").querySelector<HTMLElement>(
        ".ohb-bgtask-row-open",
      ) ?? undefined,
    );
    await until(() => element.querySelector(".ohb-bgtask-detail h2") !== null);
    expect(
      element.querySelector(".ohb-bgtask-detail-meta")?.textContent,
    ).toContain("Stop tracking it to unblock file tools.");
    const release = button(element, "Stop tracking npm run dev");
    if (!release) throw new Error("missing Stop tracking");
    // The first click only asks; the second releases.
    await click(release);
    expect(button(element, "Confirm: stop tracking npm run dev")).toBeDefined();
    await click(button(element, "Confirm: stop tracking npm run dev"));
    await until(
      () =>
        !(
          element.querySelector(".ohb-bgtask-list")?.textContent ?? ""
        ).includes("npm run dev"),
    );

    // One still managed by this ohbaby offers no action, only the restart note.
    expect(element.querySelector(".ohb-bgtask-detail")).toBeNull();
    expect(button(element, "Stop tracking npm run dev")).toBeUndefined();
    await click(
      rowFor(element, "Get-ChildItem").querySelector<HTMLElement>(
        ".ohb-bgtask-row-open",
      ) ?? undefined,
    );
    await until(() => element.querySelector(".ohb-bgtask-detail h2") !== null);
    expect(
      element.querySelector(".ohb-bgtask-detail-meta")?.textContent,
    ).toContain("Restart ohbaby to release it.");
    expect(button(element, "Stop tracking Get-ChildItem")).toBeUndefined();
  });

  it("preserves the list and restores focus to its row after reading details", async () => {
    const { element } = await mount("bg-running");
    await openTasksPage(element);
    const list = element.querySelector<HTMLElement>(".ohb-bgtask-list");
    const done = element.querySelector<HTMLButtonElement>(
      '[aria-label="Done"] h3 button',
    );
    const row = rowFor(element, "Watch tests").querySelector<HTMLButtonElement>(
      ".ohb-bgtask-row-open",
    );
    if (!list || !done || !row) throw new Error("missing list, group or row");
    await click(done);
    await click(row);
    const back = button(element, "Back to tasks");
    expect(document.activeElement).toBe(back);
    expect(list.hidden).toBe(true);
    await click(back);
    expect(element.querySelector(".ohb-bgtask-list")).toBe(list);
    expect(list.hidden).toBe(false);
    expect(done.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(row);
  });

  it.each([
    ["output", "SHELL_JOB_NOT_FOUND", "This task is no longer available."],
    ["stop", "SHELL_JOB_NOT_FOUND", "This task is no longer available."],
    [
      "stop",
      "SHELL_JOB_OTHER_BACKEND",
      "Started from another ohbaby window. Cancel it there.",
    ],
  ] as const)(
    "updates the detail after %s returns %s",
    async (operation, code, text) => {
      const { element } = await mount("bg-running", { operation, code });
      await openTasksPage(element);
      await click(
        rowFor(element, "Watch tests").querySelector<HTMLButtonElement>(
          ".ohb-bgtask-row-open",
        ) ?? undefined,
      );
      const detail = element.querySelector<HTMLElement>(".ohb-bgtask-detail");
      if (!detail) throw new Error("missing detail");
      if (operation === "stop")
        await click(button(detail, "Cancel Watch tests"));
      await until(() => detail.textContent.includes(text));
      expect(button(detail, "Cancel Watch tests")).toBeUndefined();
      if (code === "SHELL_JOB_NOT_FOUND") {
        await click(button(detail, "Back to tasks"));
        expect(button(element, "Cancel Watch tests")).toBeUndefined();
        expect(document.activeElement).toBe(
          element.querySelector(".ohb-bgtask-list"),
        );
      }
    },
  );

  it("starts on All with owner names when only subagents ran tasks", async () => {
    const { element } = await mount("bg-subagents-only");
    await openTasksPage(element);
    await until(
      () =>
        element
          .querySelector(".ohb-bgtask-toolbar button")
          ?.getAttribute("aria-label") === "Filter: All",
    );
    const owners = [...element.querySelectorAll(".ohb-bgtask-row-owner")].map(
      (item) => item.textContent,
    );
    expect(new Set(owners)).toEqual(new Set(["code-reviewer", "docs-links"]));
  });

  it("filters by owner from the menu", async () => {
    const { element } = await mount("bg-subagents");
    await openTasksPage(element);
    expect(element.querySelectorAll(".ohb-bgtask-row")).toHaveLength(1);
    await click(button(element, "Filter: Main agent"));
    const menu = document.querySelector('[role="menu"]');
    if (!menu) throw new Error("missing menu");
    await click(button(menu, "Subagents"));
    await until(() => element.querySelectorAll(".ohb-bgtask-row").length === 4);
    expect(element.querySelector(".ohb-bgtask-row-owner")).not.toBeNull();
  });
});
