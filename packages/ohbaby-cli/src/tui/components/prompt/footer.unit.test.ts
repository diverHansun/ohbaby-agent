import { describe, expect, it } from "vitest";
import type { UiCurrentModelConfig } from "ohbaby-sdk";
import { footerEffort, footerWorkspace, formatFooterRows } from "./footer.js";
import { visibleWidth } from "../../render/wrap.js";

const model: UiCurrentModelConfig = {
  id: "test",
  source: "default",
  effectiveContextWindowTokens: 100000,
  effectiveMaxOutputTokens: 4096,
  contextDiscovery: { status: "unknown" },
  provider: "test",
  baseUrl: "https://example.test",
  interfaceProvider: "anthropic",
  model: "claude-opus-5.5",
  reasoning: {
    status: "identified",
    mode: "effort",
    efforts: ["low", "high"],
    default: { effort: "low" },
  },
};

describe("footer current configuration", () => {
  it("shows the SSH device and its own main directory on resume", () => {
    expect(footerWorkspace(undefined, "/launch")).toBe("/launch");
    expect(footerWorkspace({ workingDirectory: "/project" })).toBe("/project");
    const remoteWorkspace = {
      label: "desktop",
      disconnected: false,
      accessVersion: 1,
      directories: [{ id: "main", groupId: "g", path: "C:\\Work" }],
    };
    expect(
      footerWorkspace({ workingDirectory: "/local", remoteWorkspace }),
    ).toBe("desktop · C:\\Work");
    expect(
      footerWorkspace({
        workingDirectory: "/local",
        remoteWorkspace: { ...remoteWorkspace, directories: [] },
      }),
    ).toBe("desktop");
  });
  it("uses compatible effort or confirmed default and never guesses capability", () => {
    expect(footerEffort(model, { effort: "high" })).toBe("high");
    expect(footerEffort(model, { effort: "obsolete" })).toBe("low");
    expect(footerEffort(model, null)).toBe("low");
    expect(
      footerEffort({ ...model, reasoning: undefined }, { effort: "high" }),
    ).toBeUndefined();
    expect(
      footerEffort(
        {
          ...model,
          reasoning: { status: "identified", mode: "none", efforts: [] },
        },
        { effort: "high" },
      ),
    ).toBeUndefined();
    expect(
      footerEffort(
        {
          ...model,
          reasoning: { status: "identified", mode: "effort", efforts: ["low"] },
        },
        { effort: "high" },
      ),
    ).toBeUndefined();
  });
  it.each([
    { status: "detecting", efforts: [] },
    { status: "unknown", efforts: [] },
    {
      status: "identified",
      mode: "effort",
      efforts: ["low", "high"],
      default: { enabled: false, effort: "low" },
    },
    {
      status: "identified",
      mode: "binary",
      efforts: [],
      default: { enabled: true },
    },
  ] as const)(
    "omits the effort and separator when the model has no active effort setting",
    (reasoning) => {
      const current = { ...model, reasoning };
      const preference = { effort: "high" };
      expect(footerEffort(current, preference)).toBeUndefined();
      expect(
        formatFooterRows({
          width: 80,
          model: current,
          reasoning: preference,
        })[1],
      ).toMatch(/^claude-opus-5\.5\s+—$/);
    },
  );
  it.each([120, 80, 60, 12])("bounds both rows at %i columns", (width) => {
    const rows = formatFooterRows({
      width,
      workingDirectory: "/users/test/项目/中文路径/🙂/very-long-project-name",
      model,
      reasoning: { effort: "high" },
      permission: { mode: "auto", level: "default", sessionRules: [] },
      usage: "0.2% 2k/1m",
    });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
    if (width >= 60) {
      expect(rows[0]).toMatch(/Auto · Ask for approval$/);
      expect(rows[1]).toMatch(/high\s+0.2% 2k\/1m$/);
    }
    expect(rows.join("\n")).not.toMatch(/Permission|Context|effort/);
  });
  it("clears missing current session fields instead of inventing values", () => {
    const rows = formatFooterRows({ width: 80 });
    expect(rows[0]).toMatch(/^unknown\s+unknown$/);
    expect(rows[1]).toMatch(/^unknown\s+—$/);
  });
});
