"use strict";

const { setTimeout: delay } = require("node:timers/promises");

// The two clients use separate browser profiles and the same session.
const first = "Synthetic desktop message one";
const second = "Synthetic web follow-up two";
const renamed = "Renamed shared test chat";

async function wait(wc, description, check, ...args) {
  const code = `(${check})(...${JSON.stringify(args)})`;
  const deadline = Date.now() + 20_000;
  do {
    const result = await wc.executeJavaScript(code);
    if (result) return result;
    await delay(60);
  } while (Date.now() < deadline);
  const client = await wc.executeJavaScript(
    "window.ohbabyDesktop ? 'desktop' : 'web'",
  );
  const visible = await wc.executeJavaScript(
    "document.body.innerText.slice(0, 600)",
  );
  throw new Error(`${client} timed out waiting for ${description}: ${visible}`);
}

async function send(wc, text) {
  await wait(
    wc,
    "editable composer",
    (draft) => {
      const input = document.querySelector(
        '.ohb-composer textarea[aria-label^="Message"]',
      );
      if (!input || input.disabled || input.readOnly) return false;
      input.focus();
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set.call(input, draft);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
    text,
  );
  await wait(
    wc,
    "enabled Send message",
    (draft) => {
      const send = document.querySelector(
        '.ohb-composer button[aria-label="Send message"]:enabled',
      );
      if (
        !send ||
        send.closest(".ohb-composer").querySelector("textarea").value !== draft
      )
        return false;
      send.click();
      return true;
    },
    text,
  );
}

async function history(wc, turns) {
  await wait(
    wc,
    `${turns} completed turn(s)`,
    (expected) => {
      if (document.querySelector(".ohb-composer .ohb-stop-button"))
        return false;
      const rows = document.querySelectorAll(
        "article.ohb-message-user, article.ohb-message-assistant",
      );
      return (
        rows.length === expected.length &&
        expected.every(
          (text, i) =>
            rows[i].classList.contains(
              i % 2 ? "ohb-message-assistant" : "ohb-message-user",
            ) && rows[i].textContent.includes(text),
        )
      );
    },
    [first, "OHBABY_REPLY_ONE", second, "OHBABY_REPLY_TWO"].slice(0, turns * 2),
  );
}

async function session(wc, id, title) {
  return wait(
    wc,
    title || "shared session",
    (id, title) => {
      const open = document.querySelector('button[aria-label="Open sidebar"]');
      if (open) {
        open.click();
        return false;
      }
      const row = [...document.querySelectorAll(".ohb-session-row")].find(
        (item) =>
          id
            ? item.dataset.sessionId === id
            : item.classList.contains("ohb-session-active"),
      );
      const button = row?.querySelector("button.ohb-session-main:enabled");
      if (
        !button ||
        (title &&
          row.querySelector(".ohb-session-title")?.textContent !== title)
      )
        return false;
      if (button.getAttribute("aria-current") !== "page") button.click();
      return row.dataset.sessionId;
    },
    id,
    title,
  );
}

async function testDesktopChat(desktop) {
  const app = desktop.webContents;
  await send(app, first);
  // The fixture pauses between two SSE deltas. A buffered final response
  // alone must not satisfy this check.
  await wait(app, "partial streaming answer", () =>
    [
      ...document.querySelectorAll(
        "article.ohb-message-assistant .ohb-markdown",
      ),
    ].some((node) => node.textContent.trim() === "OHBABY_"),
  );
  await history(app, 1);
  const sessionId = await session(app);
  console.log("PASS: desktop rendered partial and completed turns.");
  return sessionId;
}

async function testWebChat(web, sessionId, observer, finishReply) {
  const site = web.webContents;
  const other = observer.webContents;
  await session(other, sessionId);
  await history(other, 1);
  await session(site, sessionId);
  await history(site, 1);
  await send(site, second);
  await wait(other, "read-only progress in the desktop app", () =>
    document.body.innerText.includes(
      "This session is running in another window.",
    ),
  );
  await other.executeJavaScript(
    `document.querySelector('.ohb-composer textarea').focus()`,
  );
  await other.insertText("Unsent desktop draft");
  other.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
  other.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  await wait(
    other,
    "draft kept while occupied",
    () =>
      document.querySelector(".ohb-composer textarea")?.value ===
        "Unsent desktop draft" &&
      !document.querySelector(
        '.ohb-composer button[aria-label="Send message"]:enabled',
      ),
  );
  await finishReply(observer);
  await history(site, 2);
  await history(other, 2);
  await wait(
    other,
    "the draft is editable after the turn",
    () =>
      !document.querySelector(".ohb-occupied-strip") &&
      document.querySelector(".ohb-composer textarea")?.value ===
        "Unsent desktop draft" &&
      !!document.querySelector(
        '.ohb-composer button[aria-label="Send message"]:enabled',
      ),
  );

  await wait(
    site,
    "active chat to rename",
    (id) => {
      const row = document.querySelector(".ohb-session-row.ohb-session-active");
      const button = row?.querySelector("button.ohb-session-main:enabled");
      if (!button || row.dataset.sessionId !== id) return false;
      button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      return true;
    },
    sessionId,
  );
  await wait(
    site,
    "rename editor",
    (title) => {
      const input = document.querySelector('input[aria-label="Rename chat"]');
      if (!input) return false;
      input.value = title;
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      return true;
    },
    renamed,
  );
  await session(site, sessionId, renamed);
  // Rename is optimistic. Wait for the server's index before reloading.
  await wait(
    site,
    "saved title",
    async (id, query) => {
      const page = await window.__OHBABY_WEB__.searchSessions({ query });
      return page.results.some(
        (row) => row.session.id === id && row.session.title === query,
      );
    },
    sessionId,
    renamed,
  );
  await site.loadURL(site.getURL());
  await session(site, sessionId, renamed);
  await history(site, 2);
  console.log("PASS: Web reopened the desktop chat, continued and renamed it.");
}

async function checkResumedChat(desktop, sessionId) {
  const app = desktop.webContents;
  await session(app, sessionId, renamed);
  await history(app, 2);
  console.log("PASS: desktop reopened the renamed chat with both turns.");
}

module.exports = { testDesktopChat, testWebChat, checkResumedChat };
