"use strict";

const assert = require("node:assert/strict");
const { realpathSync } = require("node:fs");
const { mkdtemp, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");

// Run independently before and after switching from desktop to Web.
async function checkPanels({ workspace, extra, sessionId }) {
  const find = (selector) => document.querySelector(selector);
  const button = (selector, label) =>
    [...document.querySelectorAll(selector)].find(
      (node) =>
        node.textContent.trim() === label ||
        node.title === label ||
        node.querySelector(".ohb-side-panel-entry-title")?.textContent ===
          label,
    );
  const until = async (name, check) => {
    const deadline = Date.now() + 20000;
    do {
      const result = await check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 80));
    } while (Date.now() < deadline);
    throw new Error("Timed out waiting for " + name);
  };
  const click = async (selector, name) => {
    const target = await until(name || selector, () => {
      const node = name ? button(selector, name) : find(selector);
      return node && !node.disabled && node.getClientRects().length && node;
    });
    target.click();
  };
  const runtime = await until("Web runtime", () => window.__OHBABY_WEB__);
  await runtime.ready;
  await until("sidebar", () => find(".ohb-sidebar"));
  const original = runtime.openSessionId();
  if (find('[aria-label="Open sidebar"]'))
    await click('[aria-label="Open sidebar"]');
  await click(".ohb-sidebar button", "Settings");
  await click(".ohb-settings-nav button", "Memory");
  const recall = await until("Memory setting", () =>
    find(
      ".ohb-settings-dialog[aria-modal=true] .ohb-memory-row [role=switch]",
    )?.getAttribute("aria-checked"),
  );
  await click(".ohb-settings-nav button", "Archived");
  await until(
    "Archived section",
    () =>
      find(".ohb-settings-nav [aria-current=page]")?.textContent.trim() ===
      "Archived",
  );
  await click('[aria-label="Close settings"]');
  await until(
    "settings closed",
    () => !find(".ohb-settings-dialog[aria-modal=true]"),
  );

  // A new-chat draft has no server-side files. Create one isolated, empty
  // session on desktop, then reopen its persisted workspaces on Web.
  if (!sessionId) {
    await runtime.openFolder(workspace);
    await runtime.openFolder(extra);
    await runtime.openDraft(workspace);
    sessionId = (await runtime.client.createSession()).id;
  }
  await runtime.refreshCatalog();
  await runtime.openSession(sessionId, workspace);
  await until("active session", () => runtime.openSessionId() === sessionId);
  if (window.ohbabyDesktop) {
    await until(
      "primary workspace",
      () => find("button.ohb-workspace-picker")?.title === workspace,
    );
    await click("button.ohb-workspace-picker");
    const search = await until("workspace search", () =>
      find('[aria-label="Search workspaces"]'),
    );
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set.call(search, "second-");
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await click("button.ohb-workspaces-result", extra);
    await click(".ohb-confirm-actions button", "Save");
    await until("workspace save", () => !find(".ohb-workspaces-list"));
  }
  await until(
    "two workspaces",
    () =>
      find("button.ohb-workspace-picker")?.title ===
      [workspace, extra].join("\n"),
  );
  if (!find(".ohb-side-panel")) await click("[data-side-panel-toggle]");
  await until("side panel", () => find(".ohb-side-panel"));
  const openPage = async (label) => {
    if (find(".ohb-side-panel-entry")) {
      await click(".ohb-side-panel-entry button", label);
    } else {
      await click('[aria-label="Add page"]');
      await click("[role=menuitem]", label);
    }
  };
  await openPage("Files");
  const readFile = async (path, expected) => {
    await click('[role=treeitem][data-path="' + path + '"]');
    await until(path, () =>
      find(".ohb-file-text")?.textContent.includes(expected),
    );
    find('[aria-label="Back to files"]')?.click();
  };
  await readFile("fixture.txt", "OHBABY_FILE_OK");
  await click("button.ohb-root-picker");
  await click(".ohb-root-menu [role=menuitem]", extra);
  await readFile("second.txt", "OHBABY_SECOND_OK");
  const closeTab = ".ohb-side-panel-tab.is-active .ohb-side-panel-tab-close";
  await click(closeTab);
  await until("Files closed", () => !find(".ohb-files-view"));

  await openPage("Terminal");
  const lines = () =>
    [...document.querySelectorAll(".ohb-terminal .xterm-rows > div")].map(
      (row) => row.textContent.trim(),
    );
  await until("shell prompt", () => lines().some(Boolean));
  const input = find(".ohb-terminal .xterm-helper-textarea");
  input.focus();
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "echo OHBABY_PTY_OK");
  input.dispatchEvent(
    new ClipboardEvent("paste", {
      clipboardData,
      bubbles: true,
      cancelable: true,
    }),
  );
  input.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    }),
  );
  // Match a complete output line, not the command echoed at the prompt.
  await until("shell output", () => lines().includes("OHBABY_PTY_OK"));
  await click(closeTab);
  await until(
    "terminal closed",
    async () =>
      !find(".ohb-terminal") && (await runtime.terminals.list()).length === 0,
  );
  await click('[aria-label="Close side panel"]');
  if (original) await runtime.openSession(original);
  else await runtime.openDraft(workspace);
  return { sessionId, recall };
}

async function inspectPanels(window, options) {
  return window.webContents.executeJavaScript(
    `(${checkPanels})(${JSON.stringify(options)})`,
  );
}

async function testDesktopPanels({ desktop, workspace }) {
  // Windows TEMP may use a short 8.3 alias; the UI shows canonical paths.
  workspace = realpathSync.native(workspace);
  const extra = realpathSync.native(
    await mkdtemp(join(dirname(workspace), "second-")),
  );
  await writeFile(join(extra, "second.txt"), "OHBABY_SECOND_OK\n");
  const { sessionId, recall } = await inspectPanels(desktop, {
    workspace,
    extra,
  });
  assert.ok(sessionId, "Missing temporary panels session");
  console.log(
    "PASS: desktop settings, multi-workspace files and terminal echo.",
  );
  return { workspace, extra, sessionId, recall };
}

async function testWebPanels({ web, previous }) {
  const { workspace, extra, sessionId, recall } = previous;
  assert.ok(sessionId, "Expected desktop panels session");
  const state = await inspectPanels(web, { workspace, extra, sessionId });
  assert.deepEqual(state, { sessionId, recall });
  await web.webContents.executeJavaScript(
    `window.__OHBABY_WEB__.archiveSession(${JSON.stringify(sessionId)})`,
  );
  console.log(
    "PASS: Web reopened both workspace folders, matched settings and ran a terminal.",
  );
}

module.exports = { testDesktopPanels, testWebPanels };
