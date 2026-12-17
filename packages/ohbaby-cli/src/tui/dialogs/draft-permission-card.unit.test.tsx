import { render } from "ink-testing-library";
import { expect, it, vi } from "vitest";
import { DraftPermissionCard } from "./draft-permission-card.js";

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

it("passes Auto-review to the first message without a confirm", async () => {
  const onClose = vi.fn();
  const app = render(<DraftPermissionCard onClose={onClose} />);
  try {
    expect(app.lastFrame()).toMatch(
      /1\. Ask for approval[\s\S]*2\. Auto-review[\s\S]*3\. Full access/u,
    );
    app.stdin.write("2");
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(onClose.mock.calls).toEqual([["auto-review"]]);
  } finally {
    app.unmount();
  }
});

it("hides Auto-review and explains the upgrade when the daemon lacks support", () => {
  const app = render(
    <DraftPermissionCard onClose={vi.fn()} autoReviewSupported={false} />,
  );
  try {
    expect(app.lastFrame()).toContain("Permission: Permission level");
    expect(app.lastFrame()).toContain("Update the daemon to use Auto-review");
    expect(app.lastFrame()).toContain("2. Full access");
    expect(app.lastFrame()).not.toContain("2. Auto-review");
  } finally {
    app.unmount();
  }
});
