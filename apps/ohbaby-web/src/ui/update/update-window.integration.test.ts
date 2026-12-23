// @vitest-environment jsdom
// The desktop update window is a plain page without a build step or a test
// folder of its own that has a DOM, so it is checked here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { DesktopUpdateState } from "../../ohbaby-desktop.js";

const page = (name: string): string =>
  readFileSync(
    join(
      fileURLToPath(import.meta.url),
      `../../../../../ohbaby-desktop/src/update-window.${name}`,
    ),
    "utf8",
  );
const html = page("html");
const script = page("js");

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function open(first: Partial<DesktopUpdateState> = {}): Promise<{
  readonly perform: Mock<(action: string) => Promise<void>>;
  readonly push: (fields: Partial<DesktopUpdateState>) => void;
}> {
  let listener: (state: DesktopUpdateState) => void = () => undefined;
  const full = (fields: Partial<DesktopUpdateState>): DesktopUpdateState => ({
    status: "idle",
    currentVersion: "0.1.26",
    ...fields,
  });
  const perform = vi.fn<(action: string) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.replaceChildren(...parsed.body.children);
  vi.stubGlobal("ohbabyUpdate", {
    getState: () => Promise.resolve(full(first)),
    subscribe: (next: typeof listener): (() => void) => {
      listener = next;
      return () => undefined;
    },
    perform,
  });
  runInThisContext(script);
  await flush();
  return {
    perform,
    push: (fields: Partial<DesktopUpdateState>): void => {
      listener(full(fields));
    },
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const text = (id: string): string =>
  document.getElementById(id)?.textContent ?? "";
const buttons = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>("#actions button"),
];
const labels = (): string[] => buttons().map((item) => item.textContent);
const ring = (): string | null =>
  document.getElementById("ring")?.getAttribute("data-mode") ?? null;

describe("update window", () => {
  it("loads only its own files and nothing inline", () => {
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:|<style|\son\w+=|\sstyle=/u);
    expect(script).not.toMatch(/innerHTML|insertAdjacentHTML/u);
  });

  it("offers the version and mentions a terminal that updates with it", async () => {
    const { perform } = await open({
      status: "available",
      version: "0.1.27",
      cliVersion: "0.1.25",
    });
    expect(text("title")).toBe("Update available");
    expect(text("meta")).toBe("0.1.26 → 0.1.27");
    expect(text("body")).toContain("(0.1.25) will be updated too");
    expect(labels()).toEqual(["Update and restart"]);
    document.getElementById("notes")?.click();
    buttons()[0].click();
    expect(perform.mock.calls).toEqual([["releaseNotes"], ["install"]]);
    expect(buttons()[0].disabled).toBe(true);
  });

  it("draws download progress and has nothing to press meanwhile", async () => {
    const { push } = await open({
      status: "downloading",
      version: "0.1.27",
      percent: 0,
    });
    expect(text("meta")).toBe("0%");
    push({ status: "downloading", version: "0.1.27", percent: 43.6 });
    expect(text("meta")).toBe("43%");
    expect(ring()).toBe("progress");
    expect(
      document.getElementById("ring")?.style.getPropertyValue("--percent"),
    ).toBe("43");
    expect(labels()).toEqual([]);
  });

  it("explains why it is waiting and lets the user try again", async () => {
    const { perform } = await open({
      status: "ready",
      version: "0.1.27",
      message: "Wait for active tasks to finish.",
    });
    expect(text("body")).toBe("Wait for active tasks to finish.");
    expect(labels()).toEqual(["Restart to update"]);
    buttons()[0].click();
    expect(perform).toHaveBeenCalledWith("install");
  });

  it("asks before stopping a shared service, with Cancel as the default", async () => {
    const { perform, push } = await open({ status: "installing" });
    push({ status: "ready", version: "0.1.27", confirmStop: true });
    expect(labels()).toEqual(["Cancel", "Stop service and update"]);
    expect(document.activeElement).toBe(buttons()[0]);
    expect(text("body")).toContain("only the desktop app will restart");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(perform.mock.calls).toEqual([["cancel"]]);
    await flush();
    buttons()[1].click();
    expect(perform).toHaveBeenLastCalledWith("confirm");
  });

  it("names the installing step and cannot be interrupted", async () => {
    const { push } = await open({
      status: "installing",
      version: "0.1.27",
      message: "Checking for active tasks…",
    });
    expect(text("title")).toBe("Checking for active tasks…");
    expect(text("body")).toBe("");
    push({
      status: "installing",
      version: "0.1.27",
      message: "You may be asked for your password.",
    });
    expect(text("title")).toBe("Installing…");
    expect(text("body")).toContain("You may be asked for your password.");
    expect(ring()).toBe("busy");
    expect(labels()).toEqual([]);
  });

  it("keeps the reason on screen when recovery finds no update", async () => {
    const { perform, push } = await open({
      status: "checking",
      recovery: true,
      message: "A newer version of ohbaby has already updated your data.",
    });
    expect(labels()).toEqual(["Quit"]);
    push({
      status: "error",
      recovery: true,
      message: "No newer version is available yet.",
      reason: "A newer version of ohbaby has already updated your data.",
    });
    expect(text("title")).toBe("No newer version is available yet");
    expect(text("body")).toContain("already updated your data");
    expect(labels()).toEqual(["Quit", "Try again"]);
    buttons()[0].click();
    await flush();
    buttons()[1].click();
    expect(perform.mock.calls).toEqual([["quit"], ["check"]]);
  });

  it("offers only Reopen once the service has stopped", async () => {
    const { perform } = await open({
      status: "error",
      reopen: true,
      message: "Installation failed. Reopen ohbaby to try again.",
    });
    expect(text("title")).toBe("Installation failed");
    expect(text("body")).toBe("Reopen ohbaby to try again.");
    expect(labels()).toEqual(["Reopen ohbaby"]);
    buttons()[0].click();
    expect(perform).toHaveBeenCalledWith("reopen");
  });

  it("reports an action that failed and enables the buttons again", async () => {
    const { perform } = await open({ message: "You’re up to date." });
    expect(text("title")).toBe("You’re up to date");
    perform.mockRejectedValue(new Error("gone"));
    buttons()[0].click();
    await flush();
    expect(text("failure")).toBe("That didn't work. Try again.");
    expect(buttons()[0].disabled).toBe(false);
  });

  it("shows messages as text, never as markup", async () => {
    await open({ status: "error", message: "<img src=x> failed. <b>No</b>" });
    expect(document.querySelector("#view img, #view b")).toBeNull();
  });
});
