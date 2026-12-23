const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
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
      await loginPath("/bin:/usr/bin", shell),
      "/tools:/bin:/usr/bin",
    );
    assert.equal(await loginPath("/bin", join(dir, "missing")), "/bin");
  },
);
