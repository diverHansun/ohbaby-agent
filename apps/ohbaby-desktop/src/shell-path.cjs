"use strict";
const { execFile } = require("node:child_process");
const { userInfo } = require("node:os");
const { isAbsolute } = require("node:path");
const { promisify } = require("node:util");

// Finder and Linux desktop launchers may not know about Homebrew or version managers.
// Only import PATH. A shell banner, timeout or broken profile must not prevent launch.
// Aborting the signal ends the shell.
async function loginPath(
  current,
  { shell = process.env.SHELL || userInfo().shell, signal } = {},
) {
  if (signal?.aborted || !shell || !isAbsolute(shell)) return current;
  try {
    const running = promisify(execFile)(
      shell,
      ["-ilc", "printf '\\000%s\\000' \"$PATH\""],
      { timeout: 3000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 },
    );
    // execFile's own signal option sends SIGTERM, which interactive shells ignore.
    const cancel = () => running.child.kill("SIGKILL");
    signal?.addEventListener("abort", cancel, { once: true });
    const { stdout } = await running.finally(() =>
      signal?.removeEventListener("abort", cancel),
    );
    const path = stdout.split("\0")[1];
    if (path)
      return (
        [
          ...new Set(
            [...path.split(":"), ...(current || "").split(":")].filter(
              isAbsolute,
            ),
          ),
        ].join(":") || current
      );
  } catch {
    // Keep the path inherited from the launcher.
  }
  return current;
}

module.exports = { loginPath };
