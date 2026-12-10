import { render } from "ink-testing-library";
import type { CoreAPI, UiReasoningCapabilityView } from "ohbaby-sdk";
import { expect, it, vi } from "vitest";
import { EffortPanel } from "./effort-panel.js";

const effort: UiReasoningCapabilityView = {
  status: "identified",
  mode: "effort",
  efforts: ["low", "high"],
  supportsDisabled: true,
  default: { enabled: true, effort: "low" },
};

it.each([
  ["default", "model", true],
  ["explicit", "model", true],
  ["explicit", "other", false],
] as const)(
  "shows disabled thinking for %s against active %s",
  async (source, active, hint) => {
    const client = {
      getCurrentModel: (input?: { sessionId: string }) =>
        Promise.resolve(
          input
            ? {
                id: "model",
                source,
                reasoning: { ...effort, default: { enabled: false } },
              }
            : { id: active },
        ),
    } as unknown as CoreAPI;
    const onSelect = vi.fn(() => Promise.resolve());
    const app = render(
      <EffortPanel
        client={client}
        sessionId="session"
        pendingReasoning={null}
        sessionReasoning={{ effort: "high" }}
        onSelect={onSelect}
        onClose={() => undefined}
      />,
    );
    try {
      await vi.waitFor(() => {
        expect(app.lastFrame()).toContain("Thinking is off for this model.");
        expect(
          (app.lastFrame() ?? "").includes("Turn it on in /connect."),
        ).toBe(hint);
      });
      expect(app.lastFrame()).not.toMatch(/low|high|\bOff\b/);
      app.stdin.write("\r");
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  },
);

it("shows no levels for an enabled binary model", async () => {
  const client = {
    getCurrentModel: () =>
      Promise.resolve({
        source: "default",
        reasoning: { ...effort, mode: "binary", efforts: [] },
      }),
  } as unknown as CoreAPI;
  const app = render(
    <EffortPanel
      client={client}
      sessionId={null}
      pendingReasoning={null}
      onSelect={() => Promise.resolve()}
      onClose={() => undefined}
    />,
  );
  try {
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain("No reasoning levels for this model.");
    });
    expect(app.lastFrame()).not.toMatch(/\b(?:Off|On)\b/);
  } finally {
    app.unmount();
  }
});

it("marks and submits only the saved effort", async () => {
  const client = {
    getCurrentModel: () => Promise.resolve({ reasoning: effort }),
  } as unknown as CoreAPI;
  const onSelect = vi.fn(() => Promise.resolve());
  const app = render(
    <EffortPanel
      client={client}
      sessionId="session"
      pendingReasoning={null}
      sessionReasoning={{ effort: "high" }}
      onSelect={onSelect}
      onClose={() => undefined}
    />,
  );
  try {
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain("> high (saved)");
    });
    expect(app.lastFrame()).not.toMatch(/\bOff\b/);
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith({ effort: "high" });
    });
  } finally {
    app.unmount();
  }
});

it("keeps identified choices visible alongside a failed retry reason and cleanup notice", async () => {
  const client = {
    getCurrentModel: vi.fn(() =>
      Promise.resolve({
        reasoning: {
          status: "identified",
          mode: "effort",
          efforts: ["low", "high"],
          reason: "Latest probe timed out",
        },
        reasoningNotice: "unsupported-anthropic-effort-cleared",
      }),
    ),
  } as unknown as CoreAPI;
  const app = render(
    <EffortPanel
      client={client}
      sessionId={null}
      pendingReasoning={null}
      onSelect={() => Promise.resolve()}
      onClose={() => undefined}
    />,
  );
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain("high");
  });
  expect(app.lastFrame()).toContain("Latest probe timed out");
  expect(app.lastFrame()).toMatch(/Reasoning Effort.*cleared/);
  app.unmount();
});
