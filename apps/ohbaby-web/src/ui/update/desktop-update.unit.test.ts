import { describe, expect, it } from "vitest";
import type { DesktopUpdateState } from "../../ohbaby-desktop.js";
import { compareVersions, updateLabel } from "./desktop-update.js";

const state = (fields: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  status: "idle",
  currentVersion: "0.1.26",
  ...fields,
});

describe("updateLabel", () => {
  it.each<[Partial<DesktopUpdateState>, string | null]>([
    [{ status: "idle" }, null],
    [{ status: "checking" }, null],
    [{ status: "error", message: "offline" }, null],
    [{ status: "available", version: "0.1.27" }, "Update to 0.1.27"],
    [{ status: "error", version: "0.1.27" }, "Update to 0.1.27"],
    [{ status: "downloading" }, "Downloading update"],
    [{ status: "downloading", percent: 43.8 }, "Downloading 43%"],
    [{ status: "downloading", percent: 140 }, "Downloading 100%"],
    [{ status: "ready", version: "0.1.27" }, "Restart to update"],
    [{ status: "ready", cliStatus: "preparing" }, "Preparing CLI update"],
    [{ status: "ready", cliStatus: "failed" }, "Restart to update"],
    [{ status: "installing", version: "0.1.27" }, "Installing update"],
  ])("%o reads %s", (fields, label) => {
    expect(updateLabel(state(fields))).toBe(label);
  });
});

describe("compareVersions", () => {
  it.each([
    ["0.1.9", "0.1.26", -1],
    ["0.2.0", "0.1.26", 1],
    ["0.1.26", "0.1.26", 0],
    ["v0.1.26+build", "0.1.26", 0],
    ["0.1.27-beta.2", "0.1.27", -1],
    ["0.1.27", "0.1.27-beta.2", 1],
    ["0.1.27-beta.2", "0.1.27-beta.10", -1],
  ])("orders %s against %s", (left, right, sign) => {
    expect(Math.sign(compareVersions(left, right) ?? Number.NaN)).toBe(sign);
  });

  it("does not guess about something that is not a version", () => {
    expect(compareVersions("unknown", "0.1.26")).toBeNull();
    expect(compareVersions("0.1", "0.1.26")).toBeNull();
  });
});
