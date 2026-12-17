import { describe, expect, it } from "vitest";
import { uiPermissionLevelLabel } from "./permission-level.js";

describe("uiPermissionLevelLabel (T13)", () => {
  it("names the three levels apart from execution modes", () => {
    expect(uiPermissionLevelLabel("auto-review")).toBe("Auto-review");
    expect(uiPermissionLevelLabel("default")).toBe("Ask for approval");
    expect(uiPermissionLevelLabel("full-access")).toBe("Full access");
  });

  it("shows an unknown level as itself, never as another level", () => {
    expect(uiPermissionLevelLabel("future")).toBe("Unknown level (future)");
    expect(uiPermissionLevelLabel(undefined)).toBe("Unavailable");
    expect(uiPermissionLevelLabel(3)).toBe("Unavailable");
  });
});
