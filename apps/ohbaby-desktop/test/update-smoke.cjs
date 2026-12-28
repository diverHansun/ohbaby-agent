"use strict";
// Real Electron windows, renderer IPC, and local runtime. The installer and
// service responses are fixtures so this test never upgrades the machine.
const { app, Menu } = require("electron");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { desktopUpdates } = require("../src/update-window.cjs");
const { createWindow } = require("../src/window.cjs");
const { startRuntime } = require("../src/runtime.cjs");
const { browserSession } = require("../src/browser.cjs");
const { leave } = require("./leave.cjs");

const temp = mkdtempSync(join(tmpdir(), "ohbaby-update-"));
app.setPath("userData", temp);
Object.assign(process.env, {
  OHBABY_HOME: join(temp, "home"),
  OHBABY_DB_PATH: join(temp, "db", "test.db"),
  OHBABY_STORAGE_ROOT: join(temp, "storage"),
  OHBABY_LOG_DIR: join(temp, "logs"),
});
app.on("window-all-closed", () => {});
async function until(read, label) {
  for (let i = 0; i < 160; i++) {
    const val = await read();
    if (val) return val;
    await delay(50);
  }
  throw new Error("Timeout: " + label);
}
async function click(wc, label) {
  const pos = await until(
    () =>
      wc.executeJavaScript(`(()=>{
    const b=Array.from(document.querySelectorAll('button')).find(b=>!b.disabled && b.getClientRects().length && [b.textContent.trim(),b.ariaLabel,b.title].includes(${JSON.stringify(label)}));
    if(!b)return null;
    b.scrollIntoView({block:'nearest'});
    const rect=b.getBoundingClientRect();
    return {x:Math.floor(rect.x+rect.width/2),y:Math.floor(rect.y+rect.height/2)};
  })()`),
    label,
  );
  for (const type of ["mouseMove", "mouseDown", "mouseUp"])
    wc.sendInputEvent({ ...pos, type, button: "left", clickCount: 1 });
  await delay(120);
}
async function capture(wc, name) {
  if (!process.env.OHBABY_CAPTURE_DIR) return;
  await delay(450);
  const image = await wc.capturePage();
  writeFileSync(
    join(process.env.OHBABY_CAPTURE_DIR, name + ".png"),
    image.toPNG(),
  );
}

async function run() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const language = require("../src/language.cjs");
  writeFileSync(join(temp, "language.txt"), "en");
  language.initialize(app);
  const service = await startRuntime({ app });
  const download = Promise.withResolvers();
  const actions = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      return { isUpdateAvailable: true, updateInfo: { version: "0.1.27" } };
    },
    downloadUpdate() {
      actions.push("download");
      return download.promise;
    },
    quitAndInstall() {
      actions.push("install");
    },
  });
  const linked = {
    kind: "script",
    version: "0.1.25",
    file: "/fixture/bin/ohbaby",
    installDir: "/fixture/install",
    home: "/fixture/home",
    arch: process.arch,
  };
  let busy = true,
    stops = 0,
    cli = null,
    preparation = Promise.withResolvers();
  const ui = desktopUpdates({
    updater,
    currentVersion: "0.1.26",
    isQuitting: () => false,
    detect: async () => cli,
    stop: async (token) => {
      stops++;
      if (busy) return { status: "busy" };
      if (!token) return { status: "confirm", confirmation: "instance-1" };
      assert.equal(token, "instance-1");
      actions.push("stop");
      return { status: "stopped", exited: true };
    },
    inspect: async () => ({ kind: "clear", fingerprint: "a" }),
    afterStop: () => win.destroy(),
    prepareCli: (found, target) => {
      assert.deepEqual(found, linked);
      assert.equal(target, "0.1.27");
      actions.push("prepare");
      return preparation.promise;
    },
  });
  const win = createWindow(service, browserSession(new URL(service.url)), ui);
  win.once("ready-to-show", () => win.show());
  const wc = win.webContents;
  try {
    await win.loadURL(service.url);
    assert.equal(
      await wc.executeJavaScript("typeof window.ohbabyDesktop.update.perform"),
      "undefined",
    );
    const chooseLanguage = async (code) => {
      await wc.executeJavaScript(`(() => {
        const select = document.querySelector(".ohb-settings-content select");
        select.value = ${JSON.stringify(code)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await until(() => language.current().preference === code, "save " + code);
    };
    await click(wc, "Settings");
    await click(wc, "General");
    await chooseLanguage("zh-Hans");
    language.initialize(app);
    await win.loadURL(service.url);
    await click(wc, "设置");
    await click(wc, "通用");
    assert.equal(
      await wc.executeJavaScript("document.documentElement.lang"),
      "zh-Hans",
    );
    await chooseLanguage("en");
    await click(wc, "About");
    const hasText = (label) =>
      wc.executeJavaScript(
        `document.body.innerText.includes(${JSON.stringify(label)})`,
      );
    await until(() => hasText("Check for updates"), "About");
    assert.equal(await hasText("Your terminal uses"), false);
    await capture(wc, "about");
    cli = linked;
    await click(wc, "Models");
    await click(wc, "About");
    await until(
      () => hasText("Your terminal uses ohbaby 0.1.25"),
      "CLI mismatch",
    );
    assert.equal(await hasText("ohbaby update 0.1.26"), true);
    assert.deepEqual(
      await wc.executeJavaScript("window.ohbabyDesktop.update.getCliVersion()"),
      { version: "0.1.25", kind: "script" },
    );
    await capture(wc, "mismatch");
    cli = null;
    await click(wc, "Models");
    await click(wc, "About");
    await until(() => hasText("Check for updates"), "About recheck");
    assert.equal(await hasText("Your terminal uses"), false);
    cli = linked;
    await click(wc, "Check for updates");
    await until(
      () =>
        wc.executeJavaScript(
          "document.body.innerText.includes('Update to 0.1.27')",
        ),
      "About update",
    );
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await delay(300);
    await capture(wc, "sidebar");
    await click(wc, "Update to 0.1.27");
    const panel = await until(
      () => ui.panel?.isVisible() && ui.panel.webContents,
      "update window",
    );
    assert.notEqual(wc.session, panel.session);
    assert.equal(
      await panel.executeJavaScript("typeof window.ohbabyDesktop"),
      "undefined",
    );
    await capture(panel, "available");
    for (const code of [
      "zh-Hans",
      "zh-Hant",
      "ja",
      "ko",
      "es",
      "pt-BR",
      "de",
      "en",
    ]) {
      await wc.executeJavaScript(
        `window.ohbabyDesktop.language.save(${JSON.stringify(code)})`,
      );
      await until(
        () =>
          panel.executeJavaScript(
            `document.documentElement.lang === ${JSON.stringify(code)}`,
          ),
        "language " + code,
      );
      language.initialize(app);
      assert.equal(language.current().preference, code);
      assert.equal(
        await panel.executeJavaScript(
          'document.querySelector("#title").textContent',
        ),
        language.t("available"),
      );
      assert.equal(
        await panel.executeJavaScript(
          'Array.from(document.querySelectorAll("#actions button")).every(b=>b.getBoundingClientRect().right<=innerWidth && b.getBoundingClientRect().bottom<=innerHeight)',
        ),
        true,
      );
      if (code === "de" || code === "zh-Hans")
        await capture(panel, "available-" + code);
    }
    await click(panel, "Update and restart");
    updater.emit("download-progress", { percent: 43 });
    await capture(panel, "downloading");
    await until(
      () =>
        wc.executeJavaScript(
          "document.body.innerText.includes('Downloading 43%')",
        ),
      "sidebar progress",
    );
    ui.panel.close();
    await until(() => !ui.panel, "background");
    download.resolve();
    // The app is downloaded first. Waiting for the CLI, a failure and a retry
    // all leave the service alone, and so does the CLI once it is ready.
    await click(wc, "Preparing CLI update");
    const next = await until(
      () => ui.panel?.isVisible() && ui.panel.webContents,
      "waiting window",
    );
    const shows = (label) =>
      until(
        () =>
          next.executeJavaScript(
            `document.body.innerText.includes(${JSON.stringify(label)})`,
          ),
        label,
      );
    await shows("Update app only and restart");
    await capture(next, "cli-preparing");
    preparation.reject(new Error("fixture"));
    await shows("Couldn’t prepare the CLI update.");
    await capture(next, "cli-failed");
    preparation = Promise.withResolvers();
    await click(next, "Retry CLI");
    await shows("Preparing the CLI update");
    preparation.resolve({ ...linked, candidateId: "1:2:3" });
    await shows("Ready to update");
    assert.equal(stops, 0);
    await click(next, "Restart to update");
    await capture(next, "busy");
    const prepared = ["prepare", "download", "prepare"];
    assert.deepEqual(actions, prepared);
    busy = false;
    await click(next, "Try again");
    await capture(next, "confirm");
    await click(next, "Cancel");
    assert.deepEqual(actions, prepared);
    await click(wc, "Restart to update");
    const last = await until(
      () => ui.panel?.isVisible() && ui.panel.webContents,
      "retry window",
    );
    await click(last, "Restart to update");
    await click(last, "Stop service and update");
    await until(() => actions.includes("install"), "handoff");
    assert.deepEqual(actions, [...prepared, "stop", "install"]);
    const pending = JSON.parse(
      readFileSync(join(temp, "update-pending.json"), "utf8"),
    );
    assert.equal(pending.target, "0.1.27");
    assert.equal(pending.cli.candidateId, "1:2:3");
    ui.panel.close();
    await delay(100);
    assert.equal(last.isDestroyed(), false);
    updater.emit("error", new Error("fixture"));
    await until(
      () =>
        last.executeJavaScript(
          "document.body.innerText.includes('Reopen ohbaby')",
        ),
      "recover",
    );
    await capture(last, "failed");
    console.log("PASS desktop update interaction");
  } finally {
    if (!win.isDestroyed()) win.destroy();
    ui.panel?.destroy();
    await leave(service);
  }
}
run().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
