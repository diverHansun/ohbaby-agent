import { describe, expect, it } from "vitest";
import { uiPermissionLevelLabel } from "./permission-level.js";

describe("uiPermissionLevelLabel (T13)", () => {
  it("names the two levels apart from execution modes", () => {
    expect(uiPermissionLevelLabel("default")).toBe("Ask for approval");
    expect(uiPermissionLevelLabel("full-access")).toBe("Full access");
  });

  it("shows an unknown level as itself, never as another level", () => {
    expect(uiPermissionLevelLabel("auto-review")).toBe(
      "Unknown level (auto-review)",
    );
    expect(uiPermissionLevelLabel(undefined)).toBe("Unavailable");
    expect(uiPermissionLevelLabel(3)).toBe("Unavailable");
  });
});
