// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ConversationPresentation } from "./ConversationPresentation.js";
import { MessageImages } from "./MessageImages.js";

it("opens a saved message image and releases its preview URL on unmount", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = (): string => "blob:test-history-image";
      static override revokeObjectURL = revoke;
    },
  );
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const load = vi.fn().mockResolvedValue(new Blob(["snapshot"]));
  try {
    await act(async () => {
      root.render(
        <ConversationPresentation.Provider value={{ loadPromptImage: load }}>
          <MessageImages
            messageId="old-message"
            parts={[
              {
                type: "image",
                imageId: "saved-id",
                name: "photo.png",
                mimeType: "image/png",
              },
            ]}
          />
        </ConversationPresentation.Provider>,
      );
      await Promise.resolve();
    });
    expect(load).toHaveBeenCalledWith(
      "old-message",
      "saved-id",
      expect.any(AbortSignal),
    );
    const open = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open photo.png"]',
    );
    expect(open).not.toBeNull();
    act(() => {
      open?.click();
    });
    expect(
      document.querySelector('[role="dialog"] img')?.getAttribute("src"),
    ).toBe("blob:test-history-image");
  } finally {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  }
  expect(revoke).toHaveBeenCalledWith("blob:test-history-image");
});
