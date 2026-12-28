const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { loginPath } = require("../src/shell-path.cjs");

test(
  "login shell adds absolute tool paths without importing banners or duplicate entries",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ohbaby-shell-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const shell = join(dir, "test shell");
    writeFileSync(
      shell,
      '#!/bin/sh\necho login banner\nPATH="/tools:/bin:.:/tools" /bin/sh -c "$2"\n',
      { mode: 0o700 },
    );
    assert.equal(
      await loginPath("/bin:/usr/bin", { shell }),
      "/tools:/bin:/usr/bin",
    );
    const missing = join(dir, "missing");
    assert.equal(await loginPath("/bin", { shell: missing }), "/bin");
  },
);

test(
  "cancelling the launch ends a login shell that ignores SIGTERM",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ohbaby-shell-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const shell = join(dir, "shell");
    const started = join(dir, "started");
    writeFileSync(
      shell,
      `#!/bin/sh\ntrap "" TERM\necho $$ > "${started}.tmp"\nmv "${started}.tmp" "${started}"\nwhile :; do sleep 0.05; done\n`,
      { mode: 0o700 },
    );
    const launch = new AbortController();
    assert.equal(
      await loginPath("/bin", { shell, signal: AbortSignal.abort() }),
      "/bin",
    );
    assert.equal(existsSync(started), false);
    const path = loginPath("/bin", { shell, signal: launch.signal });
    while (!existsSync(started)) await delay(10);
    launch.abort();
    assert.equal(await path, "/bin");
    const pid = Number(readFileSync(started, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);
