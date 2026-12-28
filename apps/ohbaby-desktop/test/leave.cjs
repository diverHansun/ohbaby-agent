"use strict";
const assert = require("node:assert/strict");

// Quits like the App does when there is nothing to ask the user about.
async function leave(service) {
  const { status } = await service.stop();
  if (status === "detached") return;
  assert.equal(status, "stopping");
  assert.deepEqual(await service.waitForExit(), {
    exited: true,
    cleanup: "confirmed",
  });
}

module.exports = { leave };
