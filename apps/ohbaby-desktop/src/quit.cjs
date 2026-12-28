"use strict";
const { t, plural, list } = require("./language.cjs");

const EFFECTS = {
  runs: "quitRuns",
  backgroundJobs: "quitJobs",
  terminals: "quitTerminals",
  interactions: "quitRequests",
};

// Shows counts only: never a command, path, title or raw error. The first
// choice is the default and what Esc or closing the prompt means.
function promptFor({ status, impact, changed }) {
  const detach = ["detach", t("quitOnlyApp")];
  if (status === "failed")
    return {
      message: t("quitCheckFailed"),
      choices: [["cancel", t("cancel")], ["retry", t("retry")], detach],
    };
  // A stop may already be under way, so there is nothing left to cancel.
  if (status === "unknown")
    return {
      message: t("quitUnknown"),
      choices: [["recheck", t("quitRecheck")], detach],
    };
  const effects = Object.keys(EFFECTS)
    .filter((name) => impact[name])
    .map((name) => plural(EFFECTS[name], impact[name]));
  const detail = [];
  if (effects.length) detail.push(t("quitEffects", { effects: list(effects) }));
  if (impact.queued) detail.push(plural("quitQueued", impact.queued));
  return {
    message: t(changed ? "quitChanged" : "quitTitle"),
    detail: detail.join("\n"),
    choices: [
      ["cancel", t("cancel")],
      ["stop", t(effects.length ? "quitStop" : "quit")],
    ],
  };
}

// Resolves to whether the App may quit. `ask` resolves to the chosen action, or
// to undefined when the system is ending the session and nobody should answer.
async function quitService({ service, ask, closeWindows }) {
  let result = await service.stop();
  for (;;) {
    const { status } = result;
    if (status === "detached") return true;
    if (status === "stopping") {
      closeWindows();
      const { exited, cleanup } = await service.waitForExit();
      // The next start reminds the user of an unconfirmed cleanup.
      if (exited && cleanup !== "unknown") return true;
      const message = exited ? "quitUncleaned" : "quitRunning";
      console.warn("ohbaby service exit not confirmed: " + message);
      await ask({ message: t(message), choices: [["close", t("quitClose")]] });
      return true;
    }
    const connected = !service.closed.aborted;
    // Without a connection there is nothing to go back to or to confirm.
    if (!connected && status !== "unknown") {
      result = await service.recheck();
      continue;
    }
    // Losing the connection closes the prompt, whatever it was about.
    const choice = await ask(
      promptFor(result),
      connected ? service.closed : undefined,
    );
    if (choice === undefined) return false;
    if (choice === "detach") {
      service.detach();
      return true;
    }
    if (choice === "recheck" || (connected && service.closed.aborted))
      result = await service.recheck();
    else if (choice === "cancel") return false;
    // Only an answer to what was just shown is sent back.
    else result = await service.stop(result.confirmation);
  }
}

module.exports = { quitService };
