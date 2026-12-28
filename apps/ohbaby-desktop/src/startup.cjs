"use strict";
const { homedir } = require("node:os");
const { join } = require("node:path");
const { t } = require("./language.cjs");

// Failures the user can clear and retry, as reported by startRuntime.
const COPY = {
  identity: ["startupConflict", "startupConflictHelp"],
  record: ["startupRecord", "startupRecordHelp"],
  timeout: ["startupTimeout", "startupTimeoutHelp"],
  olderService: ["olderService", "olderServiceHelp"],
};
const STILL_IN_CONFLICT = ["startupConflictAgain", "startupConflictAgainHelp"];

// Where the service writes its own logs.
function logDirectory() {
  const home = process.env.OHBABY_HOME?.trim() || join(homedir(), ".ohbaby");
  const logs = process.env.OHBABY_LOG_DIR?.trim() || join(home, "logs");
  return join(logs, "serve");
}

// error.message is never shown here: only fixed text and the fields below.
function retryPrompt({ startupReason: reason, pid, fileName }, repeated) {
  const [message, help] =
    repeated && reason === "identity" ? STILL_IN_CONFLICT : COPY[reason];
  const facts = [];
  if (repeated || reason === "record") {
    if (fileName) facts.push(t("fileName", { file: fileName }));
    if (pid) facts.push(t("processId", { pid }));
    facts.push(t("logLocation", { path: logDirectory() }));
  }
  return {
    type: "warning",
    title: "ohbaby agent",
    message: t(message),
    detail: [t(help), ...facts].join("\n\n"),
    buttons: [t("retry"), t("quit")],
    defaultId: 0,
    cancelId: 1,
  };
}

// Resolves to undefined when the user quits or can no longer answer. Each retry
// is one new attempt, and any other failure goes to the caller. `showPrompt`
// resolves to the index of the chosen button.
async function startWithRetry(start, showPrompt) {
  let previous;
  for (;;) {
    try {
      return await start();
    } catch (error) {
      const reason = error?.startupReason;
      if (!Object.hasOwn(COPY, reason)) throw error;
      const choice = await showPrompt(retryPrompt(error, reason === previous));
      if (choice !== 0) return undefined;
      previous = reason;
    }
  }
}

module.exports = { startWithRetry, logDirectory };
