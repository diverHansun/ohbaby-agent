"use strict";
// What quitting asks, and what the windows do meanwhile. The service is a
// script here: runtime.test.cjs covers how each answer is reached.
const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const language = require("../src/language.cjs");
const { quitService } = require("../src/quit.cjs");
const { launch } = require("./main-app.cjs");

const none = {
  runs: 0,
  backgroundJobs: 0,
  terminals: 0,
  interactions: 0,
  queued: 0,
};
const confirm = (confirmation, impact, changed = false) => ({
  status: "confirm",
  confirmation,
  changed,
  impact: { ...none, ...impact },
});
const stopping = { status: "stopping" };
const clean = { exited: true, cleanup: "confirmed" };

function scripted(answers, outcome = clean) {
  const closed = new AbortController();
  const calls = [];
  const take = (name) => async (confirmation) => {
    calls.push(confirmation === undefined ? name : [name, confirmation]);
    assert.ok(answers.length, "unexpected " + name);
    return answers.shift();
  };
  return {
    url: "ohbaby-test:/",
    calls,
    disconnect: () => closed.abort(),
    closed: closed.signal,
    stop: take("stop"),
    recheck: take("recheck"),
    detach: () => calls.push("detach"),
    async waitForExit() {
      calls.push("wait");
      return outcome;
    },
  };
}

// Answers each prompt with the next action, like a user clicking its button.
async function quit(service, ...actions) {
  const prompts = [];
  let closed = 0;
  const leave = await quitService({
    service,
    async ask(prompt) {
      prompts.push(prompt);
      const action = actions.shift();
      if (typeof action === "function") return action();
      if (action !== undefined)
        assert.ok(prompt.choices.some(([name]) => name === action));
      return action;
    },
    closeWindows() {
      closed++;
      service.calls.push("close");
    },
  });
  return { leave, prompts, closed };
}
const offered = (prompt) => prompt.choices.map(([action]) => action);

test("an idle or shared service lets the App go without a question", async () => {
  const idle = scripted([stopping]);
  assert.deepEqual(await quit(idle), { leave: true, prompts: [], closed: 1 });
  assert.deepEqual(idle.calls, ["stop", "close", "wait"]);
  // ohbaby serve still runs, so there is no exit to wait for.
  const shared = scripted([{ status: "detached" }]);
  assert.equal((await quit(shared)).leave, true);
  assert.deepEqual(shared.calls, ["stop"]);
});

test("the prompt counts only what is affected, and cancelling sends nothing back", async () => {
  const service = scripted([
    confirm("c1", { backgroundJobs: 1, terminals: 1 }),
    confirm("c2", { runs: 2, interactions: 1, queued: 2 }),
    confirm("c3", { queued: 1 }),
  ]);
  const seen = [];
  for (let i = 0; i < 3; i++) {
    const { leave, prompts, closed } = await quit(service, "cancel");
    assert.deepEqual([leave, closed], [false, 0]);
    // The first choice is the default, and what Esc means.
    assert.deepEqual(offered(prompts[0]), ["cancel", "stop"]);
    seen.push(prompts[0]);
  }
  assert.deepEqual(service.calls, ["stop", "stop", "stop"]);
  assert.deepEqual(
    seen.map(({ message, detail }) => [message, detail]),
    [
      [
        "Quit ohbaby agent?",
        "Quitting will stop 1 background task and close 1 terminal.",
      ],
      [
        "Quit ohbaby agent?",
        "Quitting will stop 2 running tasks and cancel 1 pending request.\n2 queued messages will be kept but not sent automatically.",
      ],
      [
        "Quit ohbaby agent?",
        "1 queued message will be kept but not sent automatically.",
      ],
    ],
  );
  assert.equal(seen[0].choices[1][1], "End and quit");
  assert.equal(seen[2].choices[1][1], "Quit");
});

test("only an answer to the latest question is sent back", async () => {
  const service = scripted([
    confirm("old", { terminals: 1 }),
    confirm("new", { terminals: 1 }, true),
    stopping,
  ]);
  const { leave, prompts } = await quit(service, "stop", "stop");
  assert.equal(leave, true);
  assert.match(prompts[1].message, /changed.*confirm again/);
  // The count is the same, but the terminal is another one.
  assert.equal(prompts[1].detail, prompts[0].detail);
  assert.deepEqual(service.calls, [
    "stop",
    ["stop", "old"],
    ["stop", "new"],
    "close",
    "wait",
  ]);
});

test("a failed check offers a way out at once, and a retry starts over", async () => {
  const failed = { status: "failed" };
  const service = scripted([
    confirm("c1", { runs: 1 }),
    failed,
    confirm("c2", { runs: 1 }),
    failed,
  ]);
  const { leave, prompts } = await quit(
    service,
    "stop",
    "retry",
    "stop",
    "detach",
  );
  assert.equal(leave, true);
  assert.deepEqual(offered(prompts[1]), ["cancel", "retry", "detach"]);
  assert.deepEqual(service.calls, [
    "stop",
    ["stop", "c1"],
    "stop",
    ["stop", "c2"],
    "detach",
  ]);
  const cancelled = scripted([failed]);
  assert.equal((await quit(cancelled, "cancel")).leave, false);
  assert.deepEqual(cancelled.calls, ["stop"], "the connection stays");
});

test("after a lost reply the service is only read again", async () => {
  const unknown = { status: "unknown" };
  const service = scripted([unknown, unknown, stopping]);
  const { leave, prompts, closed } = await quit(service, "recheck", "recheck");
  assert.deepEqual([leave, closed], [true, 1]);
  assert.deepEqual(offered(prompts[0]), ["recheck", "detach"]);
  assert.deepEqual(service.calls, [
    "stop",
    "recheck",
    "recheck",
    "close",
    "wait",
  ]);
});

test("a prompt is void once its connection has ended", async () => {
  for (const [first, action] of [
    [confirm("c1", { runs: 1 }), "stop"],
    [{ status: "failed" }, "cancel"],
    [{ status: "unknown" }, "recheck"],
  ]) {
    const service = scripted([first, stopping]);
    const { leave } = await quit(service, () => {
      service.disconnect();
      return action;
    });
    assert.equal(leave, true);
    assert.deepEqual(service.calls, ["stop", "recheck", "close", "wait"]);
  }
  // It had already ended when the answer came in.
  const late = scripted([confirm("c1", { runs: 1 }), stopping]);
  late.disconnect();
  assert.deepEqual((await quit(late)).prompts, []);
});

test("an unverified end is mentioned once, and only to close the App", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [outcome, message] of [
    [clean, undefined],
    // The next start brings this one up.
    [{ exited: true, cleanup: "unconfirmed" }, undefined],
    [{ exited: true, cleanup: "unknown" }, /cleanup finished/],
    [{ exited: false, cleanup: "unknown" }, /still be running/],
  ]) {
    const service = scripted([stopping], outcome);
    const { leave, prompts } = await quit(service, "close");
    assert.equal(leave, true);
    assert.equal(prompts.length, message ? 1 : 0);
    if (!message) continue;
    assert.match(prompts[0].message, message);
    assert.deepEqual(offered(prompts[0]), ["close"]);
  }
});

test("every language fills in every prompt", async (t) => {
  t.mock.method(console, "warn", () => {});
  const profile = mkdtempSync(join(tmpdir(), "ohbaby-language-"));
  language.initialize({
    getPath: () => profile,
    getPreferredSystemLanguages: () => ["en"],
  });
  t.after(() => {
    language.save("en");
    rmSync(profile, { recursive: true, force: true });
  });
  const { languageNames } = require("../../ohbaby-web/src/i18n/locale.ts");
  for (const locale of Object.keys(languageNames)) {
    language.save(locale);
    const shown = [];
    for (const count of [1, 2]) {
      const impact = Object.fromEntries(
        Object.keys(none).map((name) => [name, count]),
      );
      const { prompts } = await quit(
        scripted([
          confirm("secret-token", impact),
          confirm("secret-token", impact, true),
          { status: "failed" },
          { status: "unknown" },
        ]),
        "stop",
        "stop",
        "retry",
        "detach",
      );
      assert.equal(prompts[0].detail.match(/\d+/g).length, 5, locale);
      shown.push(...prompts);
    }
    for (const exited of [true, false])
      shown.push(
        ...(await quit(scripted([stopping], { exited, cleanup: "unknown" })))
          .prompts,
      );
    assert.equal(shown.length, 10);
    assert.doesNotMatch(
      JSON.stringify(shown),
      /[{]\w+[}]|undefined|secret|""/,
      locale,
    );
    // The update window names the button that ends a lost terminal.
    assert.ok(language.t("waitAlone").includes(language.t("quitStop")), locale);
  }
  language.save("zh-Hans");
  const { prompts } = await quit(
    scripted([confirm("c1", { backgroundJobs: 1, terminals: 1 })]),
    "cancel",
  );
  assert.deepEqual(prompts[0], {
    message: "退出 ohbaby agent？",
    detail: "将中断 1 个后台任务，关闭 1 个终端。",
    choices: [
      ["cancel", "取消"],
      ["stop", "结束并退出"],
    ],
  });
});

// The real main process from here on.
async function open(t, service, platform) {
  const main = launch(t, [service], { platform });
  await main.next("window");
  main.lastUpdate.resolve();
  await turn();
  return main;
}

test("macOS hides the window on close and brings the same one back", async (t) => {
  const service = scripted([]);
  const { app, seen } = await open(t, service, "darwin");
  const win = seen.window;
  for (const event of ["activate", "second-instance", "activate"]) {
    win.close();
    assert.equal(win.visible, false);
    app.emit(event);
    assert.equal(win.visible, true);
  }
  win.fullScreen = true;
  win.close();
  assert.deepEqual([win.visible, win.leavingFullScreen], [true, true]);
  win.fullScreen = false;
  win.emit("leave-full-screen");
  assert.equal(win.visible, false);
  assert.deepEqual(
    [seen.windows, seen.quits, win.destroyed],
    [1, 0, undefined],
  );
  assert.deepEqual(service.calls, []);
});

test("quitting from a hidden macOS window asks in view, once, and can be cancelled", async (t) => {
  const service = scripted([
    confirm("c1", { terminals: 1 }),
    confirm("c2", { terminals: 1 }),
    stopping,
  ]);
  const main = await open(t, service, "darwin");
  const { app, seen } = main;
  const win = seen.window;
  win.close();
  app.quit();
  const prompt = await main.next("prompt");
  assert.deepEqual(
    [prompt.defaultId, prompt.cancelId, prompt.buttons],
    [0, 0, ["Cancel", "End and quit"]],
  );
  assert.equal(seen.owners[0], win);
  assert.equal(win.visible, true);
  // More attempts lead back to the same prompt, which must stay in view.
  app.quit();
  win.close();
  app.emit("activate");
  assert.equal(win.visible, true);
  main.answer(0);
  await turn();
  assert.equal(seen.prompts.length, 1);
  assert.deepEqual(
    [win.visible, win.destroyed, seen.quits],
    [true, undefined, 0],
  );

  const quit = main.next("quit");
  app.quit();
  await main.next("prompt");
  main.answer(1);
  await quit;
  assert.equal(win.destroyed, true);
  assert.deepEqual(service.calls, ["stop", "stop", ["stop", "c2"], "wait"]);
});

test("the × quits once, and nothing reopens after the service agreed to stop", async (t) => {
  for (const platform of ["win32", "linux"]) {
    const exit = Promise.withResolvers();
    const service = scripted([stopping]);
    service.waitForExit = () => exit.promise;
    const { app, seen, next } = await open(t, service, platform);
    seen.window.close();
    seen.window.close();
    await turn();
    // The window goes at once instead of waiting for the process.
    assert.equal(seen.window.destroyed, true);
    app.emit("window-all-closed");
    app.emit("second-instance");
    app.quit();
    seen.onExit(new Error("late"));
    assert.deepEqual([seen.windows, seen.quits], [1, 0]);
    const quit = next("quit");
    exit.resolve(clean);
    await quit;
    assert.deepEqual(service.calls, ["stop"]);
    assert.deepEqual(seen.prompts, []);
  }
});

test("an unexpected failure does not trap the user", async (t) => {
  t.mock.method(console, "warn", () => {});
  const service = scripted([stopping]);
  service.waitForExit = () => Promise.reject(new Error("/private/path"));
  const main = await open(t, service, "linux");
  const quit = main.next("quit");
  main.app.quit();
  await quit;
  assert.deepEqual(service.calls, ["stop", "detach"]);
  assert.doesNotMatch(
    JSON.stringify(console.warn.mock.calls.map((call) => call.arguments)),
    /private/,
  );
});

test("a system shutdown skips prompts, and a cancelled one is forgotten", async (t) => {
  for (const cancelled of [false, true]) {
    const service = scripted([
      confirm("c1", { runs: 1 }),
      confirm("c2", { runs: 1 }),
    ]);
    const main = await open(t, service, "darwin");
    const { app, seen, powerMonitor } = main;
    // It arrives while a prompt is open.
    app.quit();
    await main.next("prompt");
    powerMonitor.emit("shutdown");
    await turn();
    if (!cancelled) {
      app.quit();
      assert.equal(seen.quits, 1);
      assert.deepEqual(service.calls, ["stop"]);
      continue;
    }
    // Another app stopped the shutdown, so this one is still here.
    seen.window.close();
    assert.equal(seen.window.visible, false);
    const { now } = performance;
    t.mock.method(performance, "now", () => now.call(performance) + 61_000);
    app.quit();
    await main.next("prompt");
    assert.deepEqual([seen.window.visible, seen.quits], [true, 0]);
  }
});

test("Windows ends the session through the window", async (t) => {
  const service = scripted([]);
  const { app, seen } = await open(t, service, "win32");
  seen.window.emit("session-end");
  app.quit();
  assert.equal(seen.quits, 1);
  assert.deepEqual([service.calls, seen.prompts], [[], []]);
});

test("an installation cannot be interrupted, and its restart is not held back", async (t) => {
  for (const platform of ["darwin", "win32"]) {
    const service = scripted([]);
    const { app, seen, updates } = await open(t, service, platform);
    updates.blocking = true;
    seen.window.close();
    app.quit();
    assert.deepEqual([seen.window.visible, seen.quits], [true, 0]);
    seen.update.afterStop();
    updates.blocking = false;
    app.quit();
    assert.deepEqual([seen.window.destroyed, seen.quits], [true, 1]);
    assert.deepEqual(service.calls, []);
  }
});

test("a closed connection during installation stays with the updater", async (t) => {
  const service = scripted([]);
  const { seen, updates } = await open(t, service, "win32");
  updates.blocking = true;
  seen.onExit(new Error("private"));
  assert.equal(seen.quits, 0);
  let checked = false;
  service.stopForUpdate = () => {
    checked = true;
    return { status: "unclean", exited: true };
  };
  await seen.update.stop();
  assert.equal(checked, true);
  seen.update.afterStop();
  assert.equal(seen.window.destroyed, true);
});
