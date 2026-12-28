// @vitest-environment jsdom
// The desktop update window is a plain page without a build step or a test
// folder of its own that has a DOM, so it is checked here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInThisContext } from "node:vm";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  dictionaries,
  type Locale,
  type MessageKey,
} from "../../i18n/index.js";
import type {
  DesktopCliStatus,
  DesktopUpdateState,
} from "../../ohbaby-desktop.js";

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

type PanelState = Partial<DesktopUpdateState> & {
  locale?: Locale;
  notice?: string;
  hint?: string;
  background?: boolean;
  detail?: string;
  errorCode?: string;
  confirmUpdate?: boolean;
  detached?: boolean;
  showLogs?: boolean;
  logs?: string;
  file?: string;
};
async function open(first: PanelState = {}): Promise<{
  readonly perform: Mock<(action: string) => Promise<void>>;
  readonly push: (fields: PanelState) => void;
}> {
  let listener: (state: DesktopUpdateState) => void = () => undefined;
  const full = (fields: PanelState) => {
    const locale = fields.locale ?? "en";
    const dictionary = dictionaries[locale];
    const copy = Object.fromEntries(
      Object.entries(dictionary)
        .filter(([key]) => key.startsWith("desktop."))
        .map(([key, value]) => [key.slice(8), value]),
    );
    return {
      copy: { ...copy, cancel: dictionary["common.cancel"] },
      locale,
      status: "idle",
      currentVersion: "0.1.26",
      ...fields,
    } satisfies DesktopUpdateState & {
      copy: Record<string, string>;
      locale: Locale;
    };
  };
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
    push: (fields: PanelState): void => {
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

  it("offers the version alone when the CLI has no part in it", async () => {
    const { perform } = await open({ status: "available", version: "0.1.27" });
    expect(text("title")).toBe("Update available");
    expect(text("meta")).toBe("0.1.26 → 0.1.27");
    expect(text("body")).not.toContain("CLI");
    expect(labels()).toEqual(["Update and restart"]);
    document.getElementById("notes")?.click();
    buttons()[0].click();
    expect(perform.mock.calls).toEqual([["releaseNotes"], ["install"]]);
    expect(buttons()[0].disabled).toBe(true);
  });

  it.each<[DesktopCliStatus, MessageKey, [MessageKey, string][]]>([
    [
      "linked",
      "desktop.cli",
      [
        ["desktop.appOnlyUpdate", "appOnly"],
        ["desktop.updateRestart", "install"],
      ],
    ],
    ["npm", "desktop.cliNpm", [["desktop.updateRestart", "install"]]],
    ["other", "desktop.cliUnknown", [["desktop.appOnlyUpdate", "appOnly"]]],
  ])(
    "says what a %s CLI means for the update in every language",
    async (cliStatus, note, actions) => {
      const { perform, push } = await open();
      for (const locale of Object.keys(dictionaries) as Locale[]) {
        const messages = dictionaries[locale];
        push({ locale, status: "available", version: "0.1.27", cliStatus });
        expect(text("body")).toContain(messages[note]);
        expect(labels()).toEqual(actions.map(([label]) => messages[label]));
        expect(document.querySelectorAll(".primary")).toHaveLength(1);
        expect(buttons().at(-1)?.className).toBe("primary");
      }
      for (const [index] of actions.entries()) {
        buttons()[index].click();
        await flush();
      }
      expect(perform.mock.calls).toEqual(actions.map(([, action]) => [action]));
    },
  );

  it("warns once about an older CLI when the user leaves it out", async () => {
    const old = "An older CLI may not be able to open data";
    const { push } = await open({
      status: "downloading",
      version: "0.1.27",
      cliStatus: "skipped",
    });
    expect(text("body")).toContain("Keep this window open");
    expect(text("body")).toContain(old);
    push({ status: "ready", version: "0.1.27", cliStatus: "skipped" });
    expect(text("body")).not.toContain(old);
    expect(labels()).toEqual(["Restart to update"]);
  });

  it("stops promising an automatic restart once the CLI has failed", async () => {
    const { push } = await open({
      status: "downloading",
      version: "0.1.27",
      cliStatus: "preparing",
    });
    expect(text("body")).toContain("restart automatically");
    push({ status: "downloading", version: "0.1.27", cliStatus: "failed" });
    expect(text("body")).toBe("Couldn’t prepare the CLI update.");
    expect(labels()).toEqual([]);
  });

  it("waits for the CLI, offers a retry after a failure, then a manual restart", async () => {
    const { perform, push } = await open();
    const ready = (
      locale: Locale,
      cliStatus: DesktopCliStatus,
    ): PanelState => ({
      locale,
      status: "ready",
      version: "0.1.27",
      cliStatus,
    });
    for (const locale of Object.keys(dictionaries) as Locale[]) {
      const messages = dictionaries[locale];
      push(ready(locale, "preparing"));
      expect(text("title")).toBe(messages["desktop.cliPreparing"]);
      expect(text("body")).toContain(messages["desktop.cliWait"]);
      expect(text("body")).toContain(messages["desktop.cliOld"]);
      expect(ring()).toBe("busy");
      expect(labels()).toEqual([messages["desktop.appOnlyRestart"]]);
      push(ready(locale, "failed"));
      expect(text("title")).toBe(messages["desktop.cliNotReady"]);
      expect(text("body")).toBe(messages["desktop.cliOld"]);
      expect(ring()).toBe("progress");
      expect(labels()).toEqual([
        messages["desktop.appOnlyRestart"],
        messages["desktop.cliRetry"],
      ]);
    }
    buttons()[1].click();
    await flush();
    buttons()[0].click();
    expect(perform.mock.calls).toEqual([["retryCli"], ["appOnly"]]);
    push(ready("en", "ready"));
    expect(text("title")).toBe("Ready to update");
    expect(text("body")).toBe("Restart ohbaby to finish the update.");
    expect(labels()).toEqual(["Restart to update"]);
    expect(perform).toHaveBeenCalledTimes(2);
  });

  it("ignores the second half of a double-click", async () => {
    const { perform } = await open({
      status: "ready",
      version: "0.1.27",
      cliStatus: "failed",
    });
    buttons()[0].dispatchEvent(new MouseEvent("click", { detail: 2 }));
    expect(perform).not.toHaveBeenCalled();
    buttons()[1].dispatchEvent(new MouseEvent("click", { detail: 1 }));
    expect(perform.mock.calls).toEqual([["retryCli"]]);
  });

  it("updates only the app from startup recovery, or quits", async () => {
    const { perform } = await open({
      status: "available",
      version: "0.1.27",
      recovery: true,
      message: "A newer version of ohbaby has already updated your data.",
    });
    expect(text("body")).not.toContain("CLI");
    expect(labels()).toEqual(["Quit", "Update app only"]);
    buttons()[1].click();
    expect(perform.mock.calls).toEqual([["install"]]);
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
    expect(text("title")).toBe("Update on hold");
    expect(labels()).toEqual(["Try again"]);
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

  it("asks before updating over an unconfirmed cleanup, with Cancel as the default", async () => {
    const { perform, push } = await open();
    for (const locale of Object.keys(dictionaries) as Locale[]) {
      const messages = dictionaries[locale];
      push({ locale, status: "installing", notice: "checkTasks" });
      push({
        locale,
        status: "ready",
        version: "0.1.27",
        detached: true,
        confirmUpdate: true,
        notice: "cleanupUnconfirmed",
        showLogs: true,
        logs: "/logs/serve",
      });
      expect(text("title")).toBe(messages["desktop.waiting"]);
      expect(text("body")).toContain(messages["desktop.cleanupUnconfirmed"]);
      expect(text("body")).toContain("/logs/serve");
      expect(text("body")).toContain(messages["desktop.appOnly"]);
      expect(labels()).toEqual([
        messages["common.cancel"],
        messages["desktop.recheck"],
      ]);
      expect(document.activeElement).toBe(buttons()[0]);
    }
    buttons()[1].click();
    expect(perform.mock.calls).toEqual([["confirm"]]);
  });

  it("offers only Quit and Try again when the records block the update", async () => {
    const { push } = await open({
      status: "ready",
      version: "0.1.27",
      detached: true,
      notice: "startupRecord",
      hint: "startupRecordHelp",
      file: "daemon-state.json",
      showLogs: true,
      logs: "/logs/serve",
    });
    expect(text("body")).toContain("File: daemon-state.json");
    expect(text("body")).toContain("Log location: /logs/serve");
    expect(labels()).toEqual(["Quit", "Try again"]);
    push({
      status: "ready",
      version: "0.1.27",
      detached: true,
      notice: "recordsChanged",
      cliStatus: "skipped",
    });
    expect(text("title")).toBe("Update on hold");
    expect(text("body")).not.toContain("CLI");
    expect(labels()).toEqual(["Quit", "Try again"]);
  });

  it("names the installing step and cannot be interrupted", async () => {
    const { push } = await open({
      status: "installing",
      version: "0.1.27",
      notice: "checkTasks",
    });
    expect(text("title")).toBe("Checking for active tasks…");
    expect(text("body")).toBe("");
    push({
      status: "installing",
      version: "0.1.27",
      notice: "password",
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
      notice: "noNewer",
      reason: "A newer version of ohbaby has already updated your data.",
    });
    expect(text("title")).toBe("No newer version is available yet.");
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
      notice: "installFailed",
      hint: "retryOpen",
      detail: "installerError",
      errorCode: "EACCES",
    });
    expect(text("title")).toBe("Installation failed");
    expect(text("body")).toContain(
      "The installer could not complete the update.",
    );
    expect(text("body")).toContain("EACCES");
    expect(text("body")).toContain("Reopen ohbaby to try again.");
    expect(labels()).toEqual(["Reopen ohbaby"]);
    buttons()[0].click();
    expect(perform).toHaveBeenCalledWith("reopen");
  });

  it("reports an action that failed and enables the buttons again", async () => {
    const { perform } = await open({ notice: "current" });
    expect(text("title")).toBe("You’re up to date.");
    perform.mockRejectedValue(new Error("gone"));
    buttons()[0].click();
    await flush();
    expect(text("failure")).toBe("That didn't work. Try again.");
    expect(buttons()[0].disabled).toBe(false);
  });

  it("switches titles, warnings and actions without parsing localized sentences", async () => {
    const { push } = await open();
    for (const locale of Object.keys(dictionaries) as Locale[]) {
      const messages = dictionaries[locale];
      push({ locale, status: "downloading", background: true });
      expect(text("body")).toBe(messages["desktop.background"]);
      push({ locale, status: "ready", notice: "wait" });
      expect(text("title")).toBe(messages["desktop.waiting"]);
      expect(labels()).toEqual([messages["desktop.retry"]]);
      push({ locale, status: "installing", notice: "installing" });
      expect(text("title")).toBe(messages["desktop.installing"]);
      expect(text("body")).toContain(messages["desktop.restartAfter"]);
      push({
        locale,
        status: "error",
        notice: "downloadFailed",
        hint: "checkConnection",
      });
      expect(text("title")).toBe(messages["desktop.downloadFailed"]);
      expect(text("body")).toBe(messages["desktop.checkConnection"]);
      push({ locale, status: "ready", confirmStop: true });
      expect(document.documentElement.lang).toBe(locale);
      expect(labels()).toEqual([
        messages["common.cancel"],
        messages["desktop.stop"],
      ]);
      expect(document.activeElement).toBe(buttons()[0]);
    }
  });

  it("shows messages as text, never as markup", async () => {
    await open({ status: "error", message: "<img src=x> failed. <b>No</b>" });
    expect(document.querySelector("#view img, #view b")).toBeNull();
  });
});
