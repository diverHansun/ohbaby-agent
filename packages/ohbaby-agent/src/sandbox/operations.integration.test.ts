import { it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { localFiles, localExecution } from "../execution/local.js";
import { createTestEnvironment } from "../execution/testing.js";
import { verifiedToolResultsRoot } from "../core/tool-scheduler/tool-results-read.js";
import { preflightSandboxCommand } from "./preflight.js";
import { sensitiveResources, classifyResources } from "./denylist.js";
import { searchFilter } from "./search.js";
import type { GitReader } from "./git.js";
it("B4 classifies original and resolved target by device metadata without reading bytes", async () => {
  const files = {
    ...localFiles,
    id: "target",
    paths: { home: "/user", platform: "posix" as const, caseSensitive: true },
    targetPath: async (value: string) => value,
    readBounded: vi.fn(),
  };
  const resources = await sensitiveResources(
    files,
    [{ kind: "workspace", path: "/repo" }],
    {
      config: "/config",
      data: "/state",
      database: "/db/main",
      credentials: ["/user/.env.example"],
    },
  );
  const hits = (file: string, target = file) =>
    classifyResources(resources, file, target);
  for (const name of [
    ".ssh/test",
    ".aws/test",
    ".gnupg/a",
    ".netrc",
    ".npmrc",
    ".git-credentials",
    ".config/gh/hosts.yml",
    ".docker/config.json",
    ".kube/config",
    "kubeconfig",
    ".bashrc",
    ".profile",
    ".bash_profile",
    ".zprofile",
    ".zshrc",
    "Microsoft.PowerShell_profile.ps1",
    "TEST.KEY",
    "test.pem",
    ".env",
    ".ENV.local",
    ".env.example",
  ])
    expect(hits("/user/" + name), name).not.toEqual([]);
  for (const name of [
    "/repo/.ohbaby/mcp/settings.json",
    "/config/server/daemon-state.json",
    "/state/x",
    "/db/main",
    "/db/main-wal",
    "/db/main-shm",
    "/db/main-journal",
  ])
    expect(hits(name)).not.toEqual([]);
  for (const name of [
    "/db/main.txt",
    "/repo/mcp/settings.json",
    "/tmp/user/.ssh/id",
    "/repo/config.json",
    ...["defaults", "example", "sample", "template"].map(
      (v) => "/repo/.env." + v,
    ),
  ])
    expect(hits(name)).toEqual([]);
  expect(hits("/repo/.env.template", "/user/.ssh/id")[0].basis).toBe(
    "realpath",
  );
  expect(hits("/repo/.env", "/repo/a")[0].basis).toBe("original");
  expect(files.readBounded).not.toHaveBeenCalled();
});
it("B4 excludes trees before enumeration and secrets before content despite include", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "scope-")),
  );
  try {
    const dir = path.join(root, "restricted");
    await fs.mkdir(dir);
    for (const name of [
      "visible",
      ".env",
      ".env.example",
      "restricted/invisible",
    ])
      await fs.writeFile(path.join(root, name), "needle");
    await fs.symlink(path.join(root, ".env"), path.join(root, ".env.sample"));
    const filter = await searchFilter(
      createTestEnvironment({
        workdir: root,
        searchScope: { fsId: "local", root, exclude: [dir] },
      }),
      root,
    );
    const allowFile = vi.fn(filter.allowFile);
    const hits: string[] = [];
    const scan = await localExecution.search.grep({
      cwd: root,
      target: root,
      filter: { ...filter, allowFile },
      include: "**",
      pattern: "needle",
      signal: new AbortController().signal,
      onMatch(m) {
        hits.push(path.basename(m.path));
        return undefined;
      },
    });
    expect(scan.restricted).toBe(true);
    expect(hits.sort()).toEqual([".env.example", "visible"]);
    expect(allowFile.mock.calls.flat()).not.toContain(
      path.join(dir, "invisible"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
it("B7 never uses local output exemption for remote names", async () => {
  const env = createTestEnvironment({
    workdir: "/",
    fs: { ...localFiles, id: "other" },
    trustedRoots: () => [{ kind: "session-storage", path: "/owner" }],
  });
  expect(
    await verifiedToolResultsRoot(env, "/owner/tool-results"),
  ).toBeUndefined();
});
it("B10 tracks each copy, redirect and script operation", async () => {
  const result = await preflightSandboxCommand({
    workdir: "/repo",
    shellKind: "bash",
    command:
      'cp ../pi/src dst; cp src ../pi/dst; cat src > ../pi/out; python check.py; python "$SCRIPT"',
  });
  expect(result.operations?.map((f) => [f.operation, f.inside])).toEqual([
    ["read", false],
    ["write", true],
    ["read", true],
    ["write", false],
    ["read", true],
    ["write", false],
    ["execute", true],
  ]);
  expect(result.completeness).toBe("incomplete");
});
it("B10 preserves Git selectors and rechecks every redacted destination without treating refs as paths", async () => {
  let secret = "first";
  const readGit: GitReader = vi.fn(async ({ args, globals, env }) => {
    expect(globals).toEqual(["-C", "sub", "-c", "push.default=current"]);
    expect(env.GIT_DIR).toBe("/meta");
    if (args[0] === "rev-parse") return ["/repo/sub"];
    if (args[0] === "remote")
      return ["https://me:" + secret + "@host/path", "/other/repo"];
    return ["feature/docs"];
  });
  const run = () =>
    preflightSandboxCommand({
      workdir: "/repo",
      shellKind: "bash",
      command:
        "GIT_DIR=/meta git -C sub -c push.default=current push -u origin feature/docs",
      readGit,
    });
  const result = await run();
  expect(result.git?.[0]).toMatchObject({
    urls: ["https://host/path", "/other/repo"],
    refs: ["feature/docs"],
  });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(result.operations?.some((f) => f.original === "feature/docs")).toBe(
    false,
  );
  expect(
    result.operations?.some(
      (f) => f.absolutePath === "/other/repo" && f.operation === "write",
    ),
  ).toBe(true);
  secret = "second";
  expect((await run()).git?.[0].fingerprint).not.toBe(
    result.git?.[0].fingerprint,
  );
});
