"use strict";
// End-to-end Windows/macOS check using only a temporary profile and local pages.
// No remote debugging port or automation hooks in the production preload.
const { app, Menu } = require("electron");
const { mkdtempSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { createServer } = require("node:http");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { startRuntime } = require("../src/runtime.cjs");
const { createWindow } = require("../src/window.cjs");
const { browserSession } = require("../src/browser.cjs");
const { leave } = require("./leave.cjs");

const temp = mkdtempSync(join(tmpdir(), "ohbaby-desktop-smoke-"));
app.setPath("userData", temp);
process.env.OHBABY_HOME = join(temp, "home");
process.env.OHBABY_DB_PATH = join(temp, "ohbaby.db");
process.env.OHBABY_STORAGE_ROOT = join(temp, "storage");
process.env.OHBABY_LOG_DIR = join(temp, "logs");
app.on("window-all-closed", () => {});
const server = createServer((req, res) => {
  const name = req.url === "/" ? "First" : "Second";
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(
    "<title>" + name + "</title><h1>" + name + "</h1><a href='/next'>Next</a>",
  );
});

async function until(check, name) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(80);
  }
  throw new Error("Timed out waiting for " + name);
}

async function test() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const service = await startRuntime({ app });
  const root = new URL(service.url);
  const win = createWindow(service, browserSession(root));
  win.once("ready-to-show", () => win.show());
  const wc = win.webContents;
  const evaluate = (script) => wc.executeJavaScript(script);
  const click = async (label) => {
    const text = JSON.stringify(label);
    await until(
      () =>
        evaluate(
          "(() => { const b = [...document.querySelectorAll('button')].find(b => !b.disabled && (b.ariaLabel === " +
            text +
            " || b.title === " +
            text +
            " || b.textContent.trim() === " +
            text +
            ")); if (!b) return false; b.click(); return true; })()",
        ),
      label,
    );
  };
  const enter = async (value) => {
    await until(
      () => evaluate("!!document.querySelector('input[aria-label=Address]')"),
      "address",
    );
    await evaluate(
      "(() => {const input=document.querySelector('input[aria-label=Address]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input," +
        JSON.stringify(value) +
        "); input.dispatchEvent(new Event('input',{bubbles:true}));})()",
    );
    await click("Go");
  };
  const views = () => win.contentView.children;
  try {
    await win.loadURL(service.url);
    assert.equal(
      await evaluate("typeof window.ohbabyDesktop?.browser?.navigate"),
      "function",
    );
    await click("Open side panel");
    await click("Browser");
    await enter(base);
    await until(
      () =>
        views().length === 1 &&
        views()[0].getVisible() &&
        views()[0].webContents.getTitle() === "First",
      "first page",
    );
    const first = views()[0];
    const guest = first.webContents;
    assert.notEqual(guest.session, wc.session);
    assert.deepEqual(
      await guest.executeJavaScript(
        "[typeof window.ohbabyDesktop, typeof window.__OHBABY__, typeof require]",
      ),
      ["undefined", "undefined", "undefined"],
    );
    assert.equal(
      await guest.executeJavaScript(
        "fetch(" +
          JSON.stringify(root.origin) +
          ", {mode:'no-cors'}).then(()=>true,()=>false)",
      ),
      false,
    );
    await guest.executeJavaScript(
      "localStorage.probe='kept'; document.querySelector('a').click()",
      true,
    );
    await until(() => guest.getTitle() === "Second", "link");
    assert.ok(guest.navigationHistory.canGoBack());
    await click("Back");
    await until(() => guest.getTitle() === "First", "back");
    await click("Forward");
    await until(() => guest.getTitle() === "Second", "forward");
    await click("Reload");
    await until(
      () => !guest.isLoading() && guest.getTitle() === "Second",
      "reload",
    );
    const width = first.getBounds().width;
    await click("Expand side panel");
    await until(() => first.getBounds().width > width, "expanded view");
    await click("Restore side panel");
    await until(() => first.getBounds().width === width, "restored view");
    // Restoring the native bounds can finish before Chromium has drawn a
    // capturable frame. The menu must still capture and display its own image.
    await until(async () => {
      const frame = await guest.capturePage().catch(() => undefined);
      return first.getVisible() && frame && !frame.isEmpty();
    }, "restored page frame");
    // Both leave a still of the page in place: the first menu does not reach
    // the panel, the dialog covers the whole window.
    for (const [name, trigger] of [
      ["permission menu", "button.ohb-permission-button"],
      [
        "workspace dialog",
        "button.ohb-workspace-picker:not(.ohb-device-picker)",
      ],
    ]) {
      await evaluate(
        "document.querySelector(" + JSON.stringify(trigger) + ").click()",
      );
      await until(() => !first.getVisible(), name + " hides the native page");
      const still = await evaluate(
        "(() => { const e=document.querySelector('.ohb-browser-snapshot'); return e && {image:e.style.backgroundImage.slice(0,27), size:e.style.backgroundSize, width:e.clientWidth}; })()",
      );
      assert.equal(still?.image, 'url("data:image/jpeg;base64', name);
      // clientWidth is rounded to whole CSS pixels at fractional display scales.
      assert.equal(Math.round(parseFloat(still.size)), still.width, name);
      await evaluate(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))",
      );
      await until(() => first.getVisible(), name + " restores the page");
    }
    await click("New tab");
    await until(() => !first.getVisible(), "launcher replaces page");
    await click("Browser");
    await enter(base);
    await until(
      () =>
        views().length === 2 &&
        views()[1].getVisible() &&
        views()[1].webContents.getTitle() === "First",
      "second tab",
    );
    assert.equal(first.getVisible(), false);
    await click("Second");
    await until(() => first.getVisible(), "previous tab");
    await click("Close side panel");
    await until(() => !first.getVisible(), "collapsed");
    await click("Open side panel");
    await until(() => first.getVisible(), "reopened");
    assert.equal(await guest.executeJavaScript("localStorage.probe"), "kept");
    await click("Close First");
    await until(() => views().length === 1, "inactive tab destroyed");
    await enter(root.origin);
    await until(
      () =>
        !first.getVisible() &&
        evaluate("!!document.querySelector('.ohb-browser [role=alert]')"),
      "daemon navigation blocked",
    );
    await enter(base);
    await until(
      () => first.getVisible() && guest.getTitle() === "First",
      "recovery",
    );
    await click("Close First");
    await until(
      () => guest.isDestroyed() && views().length === 0,
      "last tab destroyed",
    );
    // Quit with the real window, an active event stream and a browser view
    // still present, as in the desktop close path.
    await click("Browser");
    await enter(base);
    await until(
      () =>
        views().length === 1 && views()[0].webContents.getTitle() === "First",
      "open view at shutdown",
    );
    await leave(service);
    console.log(
      "PASS: real Web UI, two native tabs, navigation, layout, retention, isolation, teardown.",
    );
  } catch (error) {
    console.error(
      await evaluate(
        "({buttons:[...document.querySelectorAll('button')].map(b=>b.ariaLabel||b.title||b.textContent.slice(0,28)),body:document.body.innerText.slice(0,350)})",
      ).catch(() => null),
    );
    console.error(
      views().map((v) => [
        v.getVisible(),
        v.getBounds(),
        v.webContents.getTitle(),
      ]),
    );
    throw error;
  } finally {
    win.destroy();
    await delay(200);
    await leave(service);
  }
}
test()
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  )
  .finally(() => server.close());
