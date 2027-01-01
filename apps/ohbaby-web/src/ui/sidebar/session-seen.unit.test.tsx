// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UiGlobalSession } from "ohbaby-sdk";
import { isUnread, useSeenReports, type SeenReports } from "./session-seen.js";

const ended = (ms: number): string => new Date(ms).toISOString();

function row(
  id: string,
  endedAt?: number,
  unread = endedAt !== undefined,
): UiGlobalSession {
  return {
    id,
    title: id,
    status: "active",
    createdAt: ended(0),
    updatedAt: ended(0),
    messageCount: 1,
    workspaceDirectory: null,
    workingDirectory: "/repo",
    ...(endedAt === undefined ? {} : { lastTurnEndedAt: ended(endedAt) }),
    ...(unread ? { unread: true } : {}),
  };
}

describe("isUnread", () => {
  const reported: SeenReports = new Map([["b", 5_000]]);

  it("follows the server, except for replies just reported from here", () => {
    expect(isUnread(row("a", 1_000), reported, null)).toBe(true);
    expect(isUnread(row("a", 1_000, false), reported, null)).toBe(false);
    expect(isUnread(row("b", 5_000), reported, null)).toBe(false);
    expect(isUnread(row("b", 5_001), reported, null)).toBe(true);
  });

  it("never marks the open chat", () => {
    expect(isUnread(row("a", 1_000), reported, "a")).toBe(false);
  });
});

describe("useSeenReports", () => {
  type Props = Parameters<typeof useSeenReports>[0];
  const report = vi.fn<Props["report"]>();
  let focus: boolean;
  let visibility: DocumentVisibilityState;
  let root: Root;
  let seen: SeenReports;
  let props: Props;

  function Probe(input: Props): ReactElement | null {
    seen = useSeenReports(input);
    return null;
  }
  async function render(next: Partial<Props> = {}): Promise<void> {
    props = { ...props, ...next };
    await act(async () => {
      root.render(<Probe {...props} />);
      await Promise.resolve();
    });
  }
  async function setFocus(value: boolean): Promise<void> {
    focus = value;
    await act(async () => {
      window.dispatchEvent(new Event(value ? "focus" : "blur"));
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    focus = true;
    visibility = "visible";
    vi.spyOn(document, "hasFocus").mockImplementation(() => focus);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility,
    );
    report.mockReset().mockResolvedValue(undefined);
    root = createRoot(document.createElement("div"));
    props = {
      sessions: [row("a", 1_000), row("b", 1_000)],
      activeSessionId: "a",
      activeTurnEndedAt: undefined,
      covered: false,
      report,
    };
  });
  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reports the open chat once, and again when a later reply ends", async () => {
    await render();
    expect(report.mock.calls).toEqual([["a", ended(1_000)]]);
    expect([...seen]).toEqual([["a", 1_000]]);
    // Rows read before the report still say unread; nothing is sent twice.
    await render({ sessions: [row("a", 1_000), row("b", 1_000)] });
    await setFocus(false);
    await setFocus(true);
    expect(report).toHaveBeenCalledTimes(1);
    // The chat's own run ends before the list is read again.
    await render({ activeTurnEndedAt: 2_000 });
    expect(report).toHaveBeenLastCalledWith("a", ended(2_000));
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("sends nothing when the reply was already seen or none has ended", async () => {
    await render({
      sessions: [row("a", 1_000, false), row("b")],
      activeTurnEndedAt: 1_000,
    });
    await render({ activeSessionId: "b", activeTurnEndedAt: undefined });
    await render({ activeSessionId: null });
    expect(report).not.toHaveBeenCalled();
  });

  it("waits for a visible window with focus", async () => {
    focus = false;
    await render();
    expect(report).not.toHaveBeenCalled();
    visibility = "hidden";
    await setFocus(true);
    expect(report).not.toHaveBeenCalled();
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(report.mock.calls).toEqual([["a", ended(1_000)]]);
  });

  it("waits until nothing covers the chat", async () => {
    await render({ covered: true });
    await render({ activeTurnEndedAt: 2_000 });
    expect(report).not.toHaveBeenCalled();
    await render({ covered: false });
    expect(report.mock.calls).toEqual([["a", ended(2_000)]]);
  });

  it("catches up at the next refresh when focus moved inside an iframe", async () => {
    await render({ sessions: [row("a", 1_000, false)] });
    // The iframe lost focus to another window: no event reaches this page.
    focus = false;
    await render({ activeTurnEndedAt: 2_000 });
    expect(report).not.toHaveBeenCalled();
    focus = true;
    await render({ sessions: [row("a", 2_000)] });
    expect(report.mock.calls).toEqual([["a", ended(2_000)]]);
  });

  it("retries a failed report once per refresh", async () => {
    report.mockRejectedValue(new Error("offline"));
    await render();
    expect(report).toHaveBeenCalledTimes(1);
    expect([...seen]).toEqual([]);
    await render();
    expect(report).toHaveBeenCalledTimes(1);
    await render({ sessions: [...props.sessions] });
    expect(report).toHaveBeenCalledTimes(2);
    report.mockResolvedValue(undefined);
    await render({ sessions: [...props.sessions] });
    await render({ sessions: [...props.sessions] });
    expect(report).toHaveBeenCalledTimes(3);
    expect([...seen]).toEqual([["a", 1_000]]);
  });
});
