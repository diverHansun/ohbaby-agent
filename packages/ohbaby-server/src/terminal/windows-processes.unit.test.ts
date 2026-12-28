import { afterEach, beforeEach, expect, it, vi } from "vitest";

const observeWindowsTree = vi.fn();
const loadWindowsJobApi = vi.fn();

beforeEach(() => {
  vi.doMock("ohbaby-agent", () => ({ loadWindowsJobApi, observeWindowsTree }));
});
afterEach(() => {
  vi.doUnmock("ohbaby-agent");
  vi.resetModules();
  vi.resetAllMocks();
});

it("waits for the PID that ConPTY publishes after spawn", async () => {
  const job = { activeProcesses: (): number => 1, close: vi.fn() };
  observeWindowsTree.mockReturnValue({ kind: "job", job });
  const { observeWindowsShell } = await import("./windows-processes.js");
  const native = { pid: 0 };
  const observed = observeWindowsShell(native, () => false);
  expect(observeWindowsTree).not.toHaveBeenCalled();
  native.pid = 321;
  expect(await observed).toBe(job);
  expect(observeWindowsTree.mock.calls).toEqual([[321]]);
});

it("never looks up the PID of a shell that already exited", async () => {
  const { observeWindowsShell } = await import("./windows-processes.js");
  await expect(observeWindowsShell({ pid: 321 }, () => true)).rejects.toThrow(
    "exited during startup",
  );
  expect(observeWindowsTree).not.toHaveBeenCalled();
});

it("reports why a shell cannot be tracked", async () => {
  observeWindowsTree.mockReturnValue({ kind: "unavailable", reason: "denied" });
  loadWindowsJobApi.mockReturnValue({ error: "koffi missing" });
  const { ensureWindowsProcessSupport, observeWindowsShell } =
    await import("./windows-processes.js");
  await expect(observeWindowsShell({ pid: 321 }, () => false)).rejects.toThrow(
    "denied",
  );
  expect(ensureWindowsProcessSupport).toThrow("koffi missing");
});
