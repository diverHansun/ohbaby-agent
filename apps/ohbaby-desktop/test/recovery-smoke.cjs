"use strict";
// Boot the production main process against a disposable profile. No remote
// feed, download or OS installer should ever be reached by this test.
const { app, BrowserWindow, dialog } = require("electron");
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const temp = mkdtempSync(join(tmpdir(), "ohbaby-recovery-"));
app.setPath("userData", temp);
writeFileSync(join(temp, "language.txt"), "en");
Object.assign(process.env, {
  OHBABY_HOME: join(temp, "home"),
  OHBABY_DB_PATH: join(temp, "newer.db"),
  OHBABY_STORAGE_ROOT: join(temp, "storage"),
  OHBABY_LOG_DIR: join(temp, "logs"),
  OHBABY_NO_UPDATE_CHECK: "1",
});
const database = !process.argv.includes("--startup-error");

async function run() {
  if (database) {
    const db = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(
      process.env.OHBABY_DB_PATH,
    );
    db.exec(
      "CREATE TABLE migration (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL); INSERT INTO migration VALUES ('999_future', 0)",
    );
    db.close();
    // As 0.1.27 wrote it. It explains the failure but never touches the CLI.
    writeFileSync(
      join(temp, "update-pending.json"),
      JSON.stringify({ target: "99.0.0", cli: "updated" }),
    );
  } else {
    writeFileSync(process.env.OHBABY_HOME, "not a directory");
  }
  let seen;
  dialog.showMessageBox = async (owner, options) => {
    // The startup window carries the prompt.
    assert.match(owner.webContents.getURL(), /^data:text\/html/);
    assert.ok(owner.isVisible());
    seen = options.buttons;
    return { response: 0 };
  };
  dialog.showErrorBox = (_, message) => {
    throw new Error(message);
  };
  await app.whenReady();
  app.getVersion = () => "0.1.26";
  const { autoUpdater } = require("electron-updater");
  autoUpdater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  require("../src/main.cjs");
  for (let i = 0; i < 200; i++) {
    await delay(100);
    // The startup window comes first and leaves once the update window shows.
    const [win, ...others] = BrowserWindow.getAllWindows();
    if (others.length || !win?.isVisible()) continue;
    const wc = win.webContents;
    if (!/\/update-window\.html$/.test(wc.getURL())) continue;
    const text = await wc.executeJavaScript("document.body.innerText");
    if (!text.includes("No newer version")) continue;
    assert.match(text, /Try again/);
    assert.match(text, /Quit/);
    if (database) {
      assert.equal(seen, undefined);
      assert.match(text, /The update didn't finish/);
      assert.match(text, /updated your data/);
      assert.equal(existsSync(join(temp, "update-pending.json")), false);
    } else assert.deepEqual(seen, ["Check for updates", "Quit"]);
    autoUpdater.checkForUpdates = async () => ({
      isUpdateAvailable: true,
      updateInfo: { version: "99.0.0" },
    });
    const buttons = await wc.executeJavaScript(`new Promise((resolve) => {
      const actions = document.getElementById("actions");
      new MutationObserver(() => {
        if (actions.querySelector('[data-action="install"]'))
          resolve(Array.from(actions.children, (item) => item.textContent));
      }).observe(actions, { childList: true });
      actions.querySelector('[data-action="check"]').click();
    })`);
    assert.deepEqual(buttons, ["Quit", "Update app only"]);
    if (process.env.OHBABY_CAPTURE_DIR) {
      const image = await wc.capturePage();
      writeFileSync(
        join(
          process.env.OHBABY_CAPTURE_DIR,
          database ? "recover-db.png" : "recover-error.png",
        ),
        image.toPNG(),
      );
    }
    console.log(
      "PASS desktop startup recovery",
      database ? "newer database" : "startup failed",
    );
    return;
  }
  throw new Error("No update recovery window appeared");
}
run().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
