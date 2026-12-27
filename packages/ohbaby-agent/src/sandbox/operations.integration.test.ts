import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { localFiles, localExecution } from "../execution/local.js";
import type {
  FileInfo,
  PathStat,
  ToolExecutionEnvironment,
} from "../execution/types.js";
import {
  createFileTestContext,
  createTestEnvironment,
} from "../execution/testing.js";
import { createGrepTool } from "../tools/grep.js";
import { createGlobTool } from "../tools/glob.js";
import { createListTool } from "../tools/list.js";
import { authorizedFiles, inspectFileAccess } from "./authorized-files.js";
import { verifiedToolResultsRoot } from "./tool-results-read.js";
import { preflightSandboxCommand } from "./preflight.js";
import { sensitiveResources, classifyResources } from "./denylist.js";
import { inspectBoundary, recheckBoundary } from "./facts.js";
import { remoteSearchRules, searchFilter } from "./search.js";
import type { GitReader } from "./git.js";
it("B4 classifies original and resolved target by device metadata without reading bytes", async () => {
  const files = {
    ...localFiles,
    id: "target",
    paths: { home: "/user", platform: "posix" as const, caseSensitive: true },
    targetPath: (value: string): Promise<string> => Promise.resolve(value),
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
  const hits = (
    file: string,
    target = file,
  ): ReturnType<typeof classifyResources> =>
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
it.each(["EACCES", "ELOOP"])(
  "keeps a credential sensitive without blocking unrelated reads on %s",
  async (code) => {
    const workdir = process.cwd();
    const credential = path.join(workdir, "docker", "config.json");
    const files: typeof localFiles = {
      ...localFiles,
      sensitiveLocations: () => ({ credentials: [credential] }),
      async targetPath(value: string) {
        if (value === credential)
          throw Object.assign(new Error(code), { code });
        return localFiles.targetPath(value);
      },
    };
    const env = createTestEnvironment({ workdir, fs: files });
    const { operations } = await inspectBoundary(env, [
      { original: "package.json", operation: "read" },
    ]);
    expect(operations[0].sensitive).toEqual([]);
    const page = await files.readPage({
      filePath: operations[0].realpath,
      offset: 1,
      limit: 5,
      signal: new AbortController().signal,
    });
    expect(page.output).toContain('"name"');
    expect(
      classifyResources(
        await sensitiveResources(files),
        credential,
        credential,
      ),
    ).toContainEqual({
      basis: "original",
      path: credential,
      reason: "credential",
    });
  },
);
it("protects .ohbaby segments except for trusted scratch and skill roots", async () => {
  const root = path.resolve("nested/.ohbaby");
  const roots = (
    ["session-scratch", "active-skill", "skill-output"] as const
  ).map((kind) => ({ kind, path: path.join(root, kind) }));
  const resources = await sensitiveResources(localFiles, roots);
  const env = createTestEnvironment({
    workdir: process.cwd(),
    trustedRoots: () => roots,
  });
  await expect(searchFilter(env, root)).rejects.toThrow("Excluded search root");
  for (const trusted of roots) {
    expect((await searchFilter(env, trusted.path)).excludeNames).toEqual([]);
  }
  for (const dir of [...roots.map((r) => r.path), root + "-backup"]) {
    const file = path.join(dir, "notes.txt");
    expect(classifyResources(resources, file, file)).toEqual([]);
  }
  expect(
    classifyResources(resources, path.resolve("alias"), root),
  ).toContainEqual({
    basis: "realpath",
    path: root,
    reason: "ohbaby-config",
  });
});
it("B4 excludes trees before enumeration and secrets before content despite include", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "scope-")),
  );
  try {
    const dir = path.join(root, "restricted");
    await fs.mkdir(dir);
    const workdir = path.join(root, "workspace");
    const env = createTestEnvironment({
      workdir,
      searchScope: { fsId: "local", root, exclude: [dir] },
    });
    for (const project of [
      path.join(workdir, "nested"),
      path.join(root, "outside"),
    ]) {
      const original = path.join(project, ".ohbaby", "mcp", "settings.json");
      await fs.mkdir(path.dirname(original), { recursive: true });
      await fs.writeFile(original, "needle");
      const facts = await inspectBoundary(env, [
        { original, operation: "read" },
        { original, operation: "write" },
      ]);
      for (const op of facts.operations)
        expect(op.sensitive).toContainEqual(
          expect.objectContaining({ reason: "ohbaby-config" }),
        );
    }
    const nested = path.join(workdir, "nested");
    await fs.mkdir(path.join(nested, ".ohbaby-backup"));
    await fs.writeFile(
      path.join(nested, ".ohbaby-backup", "ordinary"),
      "needle",
    );
    for (const name of [
      "visible",
      ".env",
      ".env.example",
      "restricted/invisible",
    ])
      await fs.writeFile(path.join(root, name), "needle");
    await fs.symlink(path.join(root, ".env"), path.join(root, ".env.sample"));
    const filter = await searchFilter(env, root);
    const allowFile = vi.fn(filter.allowFile.bind(filter));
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
    expect(hits.sort()).toEqual([".env.example", "ordinary", "visible"]);
    expect(
      allowFile.mock.calls.flat().map((file) => path.basename(file)),
    ).not.toContain("settings.json");
    expect(allowFile.mock.calls.flat()).not.toContain(
      path.join(dir, "invisible"),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
it("prunes nested project config before List pagination and Glob traversal", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "nested-search-")),
  );
  try {
    for (const name of [".ohbaby", ".ohbaby-backup"]) {
      const dir = path.join(root, "nested", name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "settings.json"), "needle");
    }
    const context = createFileTestContext(root);
    const list = await createListTool().execute(
      { path: "nested", limit: 1 },
      context,
    );
    expect(list.metadata).toMatchObject({ count: 1, truncated: false });
    expect(list.output).toContain(".ohbaby-backup/");
    expect(list.output).toContain("Restricted search scope");
    const glob = createGlobTool();
    const result = await glob.execute(
      { pattern: "**/.ohbaby*/**", include_ignored: true },
      context,
    );
    expect(result.metadata?.count).toBe(1);
    expect(result.output).toContain("nested/.ohbaby-backup/settings.json");
    const hidden = await glob.execute(
      { pattern: "**/.ohbaby/**", include_ignored: true },
      context,
    );
    expect(hidden.metadata).toMatchObject({ count: 0, scanComplete: true });
    expect(hidden.output).toContain("excludes protected names");
    const approved = await glob.execute(
      { pattern: "**/.ohbaby/**", include_ignored: true },
      {
        ...context,
        environment: createTestEnvironment({
          workdir: root,
          searchScope: {
            fsId: "local",
            root,
            exclude: [],
            allowSensitive: true,
          },
        }),
      },
    );
    expect(approved.output).toContain("nested/.ohbaby/settings.json");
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
  const readGit: GitReader = ({ args, globals, env }) => {
    expect(globals).toEqual(["-C", "sub", "-c", "push.default=current"]);
    expect(env.GIT_DIR).toBe("/meta");
    if (args[1] === "-z") return Promise.resolve([]);
    if (args[0] === "rev-parse") return Promise.resolve(["/repo/sub"]);
    if (args[0] === "remote")
      return Promise.resolve([
        "https://me:" + secret + "@host/path",
        "/other/repo",
      ]);
    return Promise.resolve(["feature/docs"]);
  };
  const run = (): ReturnType<typeof preflightSandboxCommand> =>
    preflightSandboxCommand({
      workdir: "/repo",
      shellKind: "bash",
      command:
        "GIT_DIR=/meta /usr/bin/git -C sub -c push.default=current push -u origin feature/docs",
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

it("B5 checks parent identity, missing ancestors, file type and alias changes before use", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "facts-")),
  );
  try {
    const env = createTestEnvironment({ workdir: root });
    const parent = path.join(root, "sub");
    await fs.mkdir(parent);
    await fs.writeFile(path.join(root, "file"), "old");
    await fs.symlink("file", path.join(root, "alias"));
    const facts = await inspectBoundary(env, [
      { original: "sub/x/y/report", operation: "write" },
      { original: "alias", operation: "search" },
    ]);
    expect(facts.operations[0].missingParents).toEqual([
      path.join(parent, "x"),
      path.join(parent, "x/y"),
    ]);
    expect((await recheckBoundary(env, facts)).valid).toBe(true);
    await fs.mkdir(path.join(parent, "x"));
    expect((await recheckBoundary(env, facts)).valid).toBe(true);
    await fs.rename(parent, parent + "-old");
    await fs.mkdir(path.join(parent, "x"), { recursive: true });
    await fs.unlink(path.join(root, "alias"));
    await fs.symlink("sub", path.join(root, "alias"));
    expect((await recheckBoundary(env, facts)).changed).toEqual([0, 1]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
it("B10 reports removed workspace coverage and the remaining copy source root", async () => {
  const workdir = process.cwd();
  const other = path.dirname(workdir);
  let selected = [workdir, other].map((path) => ({ fsId: "local", path }));
  const env = createTestEnvironment({ workdir, workspaces: () => selected });
  const run = (): ReturnType<typeof preflightSandboxCommand> =>
    preflightSandboxCommand({
      workdir,
      shellKind: "bash",
      command: "cp package.json ../out",
      trustedRoots: selected.map((r) => r.path),
    });
  const facts = await inspectBoundary(env, [], await run());
  selected = [
    { fsId: "local", path: workdir },
    { fsId: "remote", path: other },
  ];
  const review = await recheckBoundary(env, facts, await run());
  expect(review.valid).toBe(false);
  expect(review.current.operations[0].roots).toHaveLength(1);
  expect(review.current.operations[1].roots).toEqual([]);
  expect(review.changed).toEqual([]);
  expect(review.coverageChanged).toContain(1);
});

it("B5 ignores ongoing appends for read and write without discarding version information", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "append-"));
  const file = path.join(root, "out.log");
  try {
    await fs.writeFile(file, "start");
    const environment = createTestEnvironment({ workdir: root });
    const facts = await inspectBoundary(environment, [
      { operation: "read", original: file },
      { operation: "write", original: file },
    ]);
    for (let i = 0; i < 5; i++) {
      await fs.appendFile(file, "next\n");
      const review = await recheckBoundary(environment, facts);
      expect(review.valid).toBe(true);
      expect(review.current.operations[0].version).not.toEqual(
        facts.operations[0].version,
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "rechecks every cp child when a directory entry becomes an external symlink",
  async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "cp-recheck-")),
    );
    try {
      const workdir = path.join(root, "work");
      const dir = path.join(workdir, "out");
      await fs.mkdir(dir, { recursive: true });
      const env = createTestEnvironment({ workdir });
      const shell = await preflightSandboxCommand({
        workdir,
        shellKind: "bash",
        command: "cp -t out a src/b",
      });
      const facts = await inspectBoundary(env, [], shell);
      expect(
        facts.operations
          .filter((o) => o.operation === "write")
          .map((o) => o.realpath),
      ).toEqual([dir, path.join(dir, "a"), path.join(dir, "b")]);
      const external = path.join(root, "external");
      await fs.writeFile(external, "");
      await fs.symlink(external, path.join(dir, "b"));
      const review = await recheckBoundary(env, facts, shell);
      expect(review.valid).toBe(false);
      expect(review.current.operations.at(-1)).toMatchObject({
        realpath: external,
        operation: "write",
        roots: [],
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("S2 classifies Linux process credentials by both spellings, without reading a process", async () => {
  const files = {
    ...localFiles,
    id: "linux",
    paths: {
      home: "/account",
      platform: "posix" as const,
      caseSensitive: true,
    },
    targetPath: (path: string): Promise<string> =>
      Promise.resolve(path === "/account/.ssh" ? "/x/keys" : path),
    sensitiveLocations: (): { data: string } => ({ data: "/product" }),
    realpath: (path: string): Promise<string> => Promise.resolve(path),
    stat: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error(), { code: "ENOENT" })),
  };
  const roots = [
    {
      kind: "session-scratch" as const,
      path: "/product/sessions/owner/scratch",
      source: files.id,
    },
  ];
  const r = await sensitiveResources(files, roots);
  for (const path of [
    "/proc/self/environ",
    "/proc/4321/environ",
    "/proc/21/task/44/environ",
    "/proc/thread-self/environ",
    "/product/sessions/other/scratch/.env.example",
    "/x/keys/.env.example",
    roots[0].path + "/.env",
  ]) {
    expect(classifyResources(r, "/ordinary", path)).toContainEqual(
      expect.objectContaining({ basis: "realpath" }),
    );
    expect(classifyResources(r, path, "/ordinary")).toContainEqual(
      expect.objectContaining({ basis: "original" }),
    );
  }
  for (const path of [
    "/proc/cpuinfo",
    "/x/environ",
    "/x/.env.example",
    roots[0].path + "/ok",
  ])
    expect(classifyResources(r, path, path)).toEqual([]);
  const env = createTestEnvironment({
    fs: files,
    workdir: "/x",
    platform: "linux",
    trustedRoots: () => roots,
  });
  expect((await searchFilter(env, "/", "content")).excludeTrees).toContain(
    "/proc",
  );
  await expect(searchFilter(env, "/proc", "content")).rejects.toThrow(
    "Linux system files",
  );
  expect((await searchFilter(env, "/proc")).excludeNames).not.toContain(
    "environ",
  );
  expect((await searchFilter(env, "/x", "content")).excludeNames).not.toContain(
    "environ",
  );
  expect(
    (
      await searchFilter(
        {
          ...env,
          searchScope: {
            root: "/",
            fsId: files.id,
            exclude: [],
            allowSensitive: true,
          },
        },
        "/",
        "content",
      )
    ).excludeTrees,
  ).toEqual(["/proc", "/sys"]);
  await expect(
    (await searchFilter(env, roots[0].path, "content")).allowFile(
      roots[0].path + "/ok",
    ),
  ).resolves.toBe(true);
});

it("S2 keeps a known inaccessible exclusion but stops on an unresolved credential redirect", async () => {
  const denied = Object.assign(new Error("unavailable"), { code: "EACCES" });
  const files = {
    ...localFiles,
    id: "ssh",
    paths: { home: "/home", platform: "posix" as const, caseSensitive: true },
    sensitiveLocations: (): { data: string } => ({ data: "/x/exclude" }),
    targetPath: (value: string): Promise<string> => Promise.resolve(value),
    stat: vi.fn().mockRejectedValue(denied),
  };
  const env = createTestEnvironment({ workdir: "/x", fs: files });
  const filter = await searchFilter(env, "/x", "content");
  expect(filter.restricted).toBe(true);
  expect(filter.excludeTrees).toContain("/x/exclude");
  files.targetPath = (path: string): Promise<string> =>
    path === "/home/.ssh" ? Promise.reject(denied) : Promise.resolve(path);
  files.stat.mockResolvedValue({ isSymbolicLink: () => true });
  await expect(searchFilter(env, "/x", "content")).rejects.toBe(denied);
  await expect(
    inspectBoundary(env, [{ operation: "read", original: "file" }]),
  ).rejects.toBe(denied);
});

it.each([
  ["/home/.ssh", "/home/.aws"],
  ["/home/.aws", "/home/.ssh"],
])(
  "P1 keeps declared alias order and failure when %s answers before %s",
  async (first, second) => {
    async function load(fail: boolean): Promise<{
      hits: string[];
      peak: number;
    }> {
      let answered!: () => void;
      const gate = new Promise<void>((resolve) => {
        answered = resolve;
      });
      let active = 0;
      let peak = 0;
      const resources = await sensitiveResources({
        id: "ssh",
        paths: { home: "/home", platform: "posix", caseSensitive: true },
        sensitiveLocations: () => ({}),
        async targetPath(value) {
          peak = Math.max(peak, ++active);
          await (value === second ? gate : Promise.resolve());
          active--;
          if (value === first) setImmediate(answered);
          if (value !== first && value !== second) return value;
          if (fail) throw Object.assign(new Error(value), { code: "EIO" });
          return "/shared";
        },
      });
      return {
        hits: classifyResources(resources, "/shared/key", "/shared/key").map(
          (hit) => hit.reason,
        ),
        peak,
      };
    }
    expect(await load(false)).toEqual({
      hits: ["ssh-key-dir", "aws-credentials"],
      peak: 4,
    });
    await expect(load(true)).rejects.toThrow("/home/.ssh");
  },
);

it.each([
  "aliases",
  "constraint",
  "unresolved",
  "early failure",
  "without capability",
])("P2 judges batched lookups like separate ones (%s)", async (scenario) => {
  const fail = (code: string, origin?: string): Error =>
    Object.assign(new Error(code + String(origin)), { code, origin });
  const outcomes = new Map<string, string | Error>([
    ["/home/.ssh", "/shared"],
    ["/home/.aws", "/shared"],
    ["/home/.gnupg", fail("ELOOP", "os")],
    ["/home/.docker/config.json", fail("EACCES", "os")],
    ["/home/.netrc", "/secrets/netrc"],
    ["/x/.ohbaby", fail("ENOENT", "os")],
  ]);
  if (scenario === "constraint")
    outcomes.set("/home/.kube/config", fail("EACCES", "constraint"));
  if (scenario === "unresolved") outcomes.set("/home/.npmrc", fail("EIO"));
  if (scenario === "early failure") {
    outcomes.set("/config", fail("EIO", "first"));
    outcomes.set("/home/.ssh", fail("EIO", "second"));
  }
  const lookup = (value: string): Promise<string> => {
    const outcome = outcomes.get(value) ?? value;
    return typeof outcome === "string"
      ? Promise.resolve(outcome)
      : Promise.reject(outcome);
  };
  const targetPath = vi.fn(lookup);
  const targetPaths = vi.fn((values: readonly string[]) =>
    Promise.all(
      values.map((value) =>
        lookup(value).then(
          (path) => ({ path }),
          (error: unknown) => ({ error: error as Error }),
        ),
      ),
    ),
  );
  const stat = vi.fn(() =>
    Promise.resolve({ isDirectory: () => false, isSymbolicLink: () => false }),
  );
  const load = async (batch: boolean): Promise<unknown> => {
    stat.mockClear();
    const table = await sensitiveResources(
      {
        id: "ssh",
        paths: { home: "/home", platform: "posix", caseSensitive: true },
        sensitiveLocations: () => ({ config: "/config", data: "/data" }),
        targetPath,
        ...(batch && { targetPaths }),
        stat,
      },
      [{ kind: "workspace", path: "/x" }],
    ).then(
      ({ trees, files }) => ({ trees, files: [...files] }),
      (error: unknown) => ({ error }),
    );
    return { table, stats: stat.mock.calls };
  };
  const separate = structuredClone(await load(false));
  expect(targetPaths).not.toHaveBeenCalled();
  if (scenario === "without capability") {
    expect(targetPath).toHaveBeenCalledTimes(12);
    return;
  }
  targetPath.mockClear();
  expect(structuredClone(await load(true))).toEqual(separate);
  expect(targetPath).not.toHaveBeenCalled();
  expect(targetPaths.mock.calls).toEqual([
    [
      [
        "/config",
        "/data",
        "/x/.ohbaby",
        "/home/.ssh",
        "/home/.aws",
        "/home/.gnupg",
        "/home/.config/gh/hosts.yml",
        "/home/.docker/config.json",
        "/home/.kube/config",
        "/home/.netrc",
        "/home/.npmrc",
        "/home/.git-credentials",
      ],
    ],
  ]);
});

it("P1 builds the sensitive table only for a search that filters with it", async () => {
  const failed = Object.assign(new Error("alias query failed"), {
    code: "EIO",
  });
  const missing = Object.assign(new Error(), { code: "ENOENT" });
  const queried: string[] = [];
  const search = (allowSensitive: boolean): ReturnType<typeof searchFilter> => {
    queried.length = 0;
    return searchFilter(
      createTestEnvironment({
        workdir: "/x",
        platform: "linux",
        fs: {
          ...localFiles,
          id: "ssh",
          paths: { home: "/home", platform: "posix", caseSensitive: true },
          sensitiveLocations: () => ({}),
          targetPath(value) {
            queried.push(value);
            return value === "/home/.ssh"
              ? Promise.reject(failed)
              : Promise.resolve(value === "/x/link" ? "/x/deny" : value);
          },
          realpath: (value) => Promise.resolve(value),
          stat: () => Promise.reject(missing),
        },
        searchScope: {
          fsId: "ssh",
          root: "/x",
          exclude: ["/x/link"],
          allowSensitive,
        },
      }),
      "/x",
      "content",
    );
  };
  await expect(search(false)).rejects.toBe(failed);
  const filter = await search(true);
  expect(queried).toEqual(["/x/link"]);
  expect(remoteSearchRules(filter, "ssh", "/x")).toEqual({
    restricted: false,
    caseSensitive: true,
    allowSensitive: true,
    excludeTrees: ["/x/link", "/x/deny"],
    excludeNames: [],
    excludeFiles: [],
  });
  expect(await filter.allowFile("/x/.env")).toBe(true);
  expect(await filter.allowFile("/x/deny/file")).toBe(false);
});

it.each(
  ["list", "glob", "grep"].flatMap((tool) =>
    [true, false].map((restore) => ({ tool, restore })),
  ),
)(
  "S2 rejects a same-name local directory swap during $tool (restore=$restore)",
  async ({ tool, restore }) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "local-swap-")),
    );
    const x = path.join(root, "x");
    const swapped = async <T>(action: () => Promise<T>): Promise<T> => {
      await fs.rename(x, x + ".old");
      await fs.mkdir(x);
      await fs.writeFile(path.join(x, "replacement"), "match replacement");
      try {
        return await action();
      } finally {
        if (restore) {
          await fs.rename(x, x + ".new");
          await fs.rename(x + ".old", x);
        }
      }
    };
    try {
      await fs.mkdir(x);
      const env = createTestEnvironment({
        workdir: root,
        fs: {
          ...localFiles,
          readdir: (...args) => swapped(() => localFiles.readdir(...args)),
        },
        search: {
          ...localExecution.search,
          grep: (input) => swapped(() => localExecution.search.grep(input)),
          glob: (input) => swapped(() => localExecution.search.glob(input)),
        },
      });
      const access = await inspectFileAccess(
        env,
        x,
        tool === "grep" ? "search" : "tree",
        false,
      );
      if (!access) throw new Error("Missing approval");
      const bound = authorizedFiles(env, access, false);
      const impl =
        tool === "list"
          ? createListTool()
          : tool === "glob"
            ? createGlobTool()
            : createGrepTool();
      await expect(
        impl.execute(
          {
            path: x,
            ...(tool !== "list" && {
              pattern: tool === "glob" ? "**" : "match",
            }),
          },
          { ...createFileTestContext(root), environment: bound },
        ),
      ).rejects.toThrow(/changed/iu);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
describe("P3 combined path and state facts", () => {
  type State = "file" | "directory" | Error;
  const failed = (code: string): Error =>
    Object.assign(new Error(code), { code });
  // One table of resolutions and states answers both kinds of executor.
  function device(
    combined: boolean,
    entries: Partial<Record<string, { path?: string | Error; state?: State }>>,
  ): { env: ToolExecutionEnvironment; calls: string[] } {
    const calls: string[] = [];
    const resolve = (path: string): string => {
      const answer = entries[path]?.path ?? path;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const state = (path: string): FileInfo => {
      const kind = entries[path]?.state ?? "directory";
      if (kind instanceof Error) throw kind;
      return {
        isFile: () => kind === "file",
        isDirectory: () => kind === "directory",
        isSymbolicLink: () => false,
        dev: 1,
        ino: 2,
        size: 0,
        mtimeMs: 0,
        version: ["1", "2", "0", "0", "0"],
      };
    };
    const record =
      <T>(op: string, action: (path: string) => T) =>
      (path: string): Promise<T> => {
        calls.push(op + " " + path);
        return new Promise((done) => {
          done(action(path));
        });
      };
    const env = createTestEnvironment({
      workdir: "/w",
      assertCurrent: vi.fn(),
      watchWrite: (path) => calls.push("watch " + path),
      fs: {
        ...localFiles,
        id: "ssh",
        paths: { home: "/home", platform: "posix", caseSensitive: true },
        sensitiveLocations: () => ({}),
        targetPaths: (paths) =>
          Promise.resolve(paths.map((path) => ({ path }))),
        realpath: record("realpath", resolve),
        targetPath: record("targetPath", resolve),
        stat: record("stat", state),
        ...(combined && {
          pathStat: record("pathStat", (path): PathStat => {
            const target = resolve(path);
            try {
              return { path: target, info: state(target) };
            } catch (error) {
              return { path: target, error: error as Error };
            }
          }),
        }),
      },
    });
    return { env, calls };
  }
  const inspect = (
    env: ToolExecutionEnvironment,
    original = "/w/a",
  ): ReturnType<typeof inspectBoundary> =>
    inspectBoundary(env, [{ operation: "write", original }]);

  it.each([true, false])(
    "reads the same facts in one or two queries (combined=%s)",
    async (combined) => {
      const { env, calls } = device(combined, {
        "/w/link": { path: "/w/a" },
        "/w/a": { state: "file" },
      });
      const { operations } = await inspect(env, "/w/link");
      expect(operations[0]).toMatchObject({
        lexical: "/w/link",
        realpath: "/w/a",
        type: "file",
        identity: ["1", "2"],
      });
      expect(calls).toEqual(
        combined
          ? ["pathStat /w", "pathStat /w/link"]
          : ["realpath /w", "stat /w", "targetPath /w/link", "stat /w/a"],
      );
    },
  );

  it.each([true, false])(
    "treats only a resolved target without state as missing (combined=%s)",
    async (combined) => {
      const gone = failed("ENOENT");
      const absent = device(combined, { "/w/a": { state: gone } });
      expect((await inspect(absent.env)).operations[0]).toMatchObject({
        realpath: "/w/a",
        type: "missing",
      });
      // A dangling link fails to resolve with the same code.
      const dangling = device(combined, { "/w/a": { path: gone } });
      await expect(inspect(dangling.env)).rejects.toBe(gone);
      const denied = failed("EACCES");
      const refused = device(combined, { "/w/a": { state: denied } });
      await expect(inspect(refused.env)).rejects.toBe(denied);
      expect(
        refused.calls.filter((call) => call.endsWith(" /w/a")),
      ).toHaveLength(combined ? 1 : 2);
    },
  );

  it.each([true, false])(
    "diagnoses a redirected workspace before its new state (combined=%s)",
    async (combined) => {
      for (const state of ["directory", failed("EACCES")] as const) {
        const moved = device(combined, {
          "/w": { path: "/other" },
          "/other": { state },
        });
        await expect(inspect(moved.env)).rejects.toThrow(
          "Working directory changed",
        );
        expect(moved.calls).toEqual([combined ? "pathStat /w" : "realpath /w"]);
      }
      const file = device(combined, { "/w": { state: "file" } });
      await expect(inspect(file.env)).rejects.toThrow(
        "Working directory changed",
      );
      const denied = failed("EACCES");
      const refused = device(combined, { "/w": { state: denied } });
      await expect(inspect(refused.env)).rejects.toBe(denied);
    },
  );

  it("watches a shell write between its path and state", async () => {
    const { env, calls } = device(true, { "/w/a": { state: "file" } });
    const command = await preflightSandboxCommand({
      command: "cat a > b",
      shellKind: "bash",
      workdir: "/w",
      files: env.fs,
    });
    calls.length = 0;
    await inspectBoundary(env, [], command);
    expect(calls).toContain("pathStat /w/a");
    const at = calls.indexOf("targetPath /w/b");
    expect(calls.slice(at, at + 3)).toEqual([
      "targetPath /w/b",
      "watch /w/b",
      "stat /w/b",
    ]);
    expect(calls).not.toContain("pathStat /w/b");
  });
});

it.each([
  { name: "plain target", input: "C:\\w\\a", reused: true },
  { name: "target relative to cwd", input: "a", reused: true },
  { name: "other spelling", input: "C:\\W\\A", real: "C:\\w\\a" },
  { name: "link", input: "C:\\w\\link", real: "C:\\w\\a" },
  { name: "host file", input: "C:\\w\\a", id: "local" },
  { name: "system file", input: "/proc/cpuinfo", platform: "linux" },
  { name: "other file type", input: "C:\\w\\a", type: "pipe" },
  { name: "directory for Read", input: "C:\\w\\a", type: "directory" },
])(
  "P3 reuses only a settled remote target ($name)",
  async ({ input, real, id = "ssh", platform = "win32", type, reused }) => {
    const windows = platform === "win32";
    const realpath = vi.fn((path: string) => Promise.resolve(real ?? path));
    const assertCurrent = vi.fn();
    const env = createTestEnvironment({
      workdir: windows ? "C:\\w" : "/w",
      platform,
      fs: {
        ...localFiles,
        id,
        paths: {
          home: windows ? "C:\\home" : "/home",
          platform: windows ? "win32" : "posix",
          caseSensitive: !windows,
        },
        sensitiveLocations: () => ({}),
        realpath,
        targetPath: (path) =>
          Promise.resolve(path === input ? (real ?? path) : path),
        stat: vi.fn().mockResolvedValue({
          isFile: () => !type,
          isDirectory: () => type === "directory",
          version: ["1", "2", "0", "0", "0"],
        }),
      },
    });
    const access = await inspectFileAccess(env, input, "read", false);
    if (!access) throw new Error("Missing facts");
    const bound = authorizedFiles({ ...env, assertCurrent }, access, false);
    const target = access.accessIdentity;
    expect(await bound.resolvePathForExisting(input)).toBe(target);
    expect(realpath).toHaveBeenCalledTimes(reused ? 0 : 1);
    if (!reused) return;
    await bound.resolvePathForExisting(input, { fresh: true });
    expect(realpath).toHaveBeenCalledOnce();
    // Case-insensitive systems still ask about another spelling.
    expect(await bound.resolvePathForExisting("C:\\W\\A")).toBe(target);
    expect(realpath).toHaveBeenCalledTimes(2);
    assertCurrent.mockImplementation(() => {
      throw new Error("revoked");
    });
    await expect(bound.resolvePathForExisting(input)).rejects.toThrow(
      "revoked",
    );
  },
);

it.each(["constraint", "os", undefined])(
  "S2 distinguishes Windows credential alias constraints from unrelated OS denial (%s)",
  async (origin) => {
    const denied = Object.assign(new Error("unverified drive transition"), {
      code: "EACCES",
      origin,
    });
    const home = "C:\\acct";
    const credential = home + "\\.docker\\config.json";
    const dest = "D:\\moved\\config.json";
    const env = createTestEnvironment({
      workdir: "C:\\w1",
      fs: {
        ...localFiles,
        id: "ssh",
        paths: { home, platform: "win32", caseSensitive: false },
        sensitiveLocations: () => ({}),
        targetPath: (path) =>
          path === credential ? Promise.reject(denied) : Promise.resolve(path),
        stat: vi.fn().mockImplementation((path: string) =>
          path === credential
            ? Promise.reject(denied)
            : Promise.resolve({
                isFile: () => true,
                isDirectory: () => false,
                version: ["1", "2", "0", "0", "0"],
              }),
        ),
      },
    });
    if (origin === "os") {
      const facts = await inspectBoundary(env, [
        { operation: "read", original: "D:\\ordinary.txt" },
      ]);
      expect(facts.operations[0].sensitive).toEqual([]);
      return;
    }
    await expect(
      inspectBoundary(env, [{ operation: "read", original: dest }]),
    ).rejects.toBe(denied);
    await expect(searchFilter(env, "D:\\moved", "content")).rejects.toBe(
      denied,
    );
  },
);

it.each(["list", "glob"])(
  "S2 refuses a file replaced by a directory before local %s",
  async (name) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "s2-shape-")),
    );
    try {
      const x = path.join(root, "x");
      await fs.writeFile(x, "text");
      const env = createTestEnvironment({ workdir: root });
      const file = await inspectFileAccess(env, x, "tree", false);
      if (!file) throw new Error("Missing approval");
      const bound = authorizedFiles(env, file, false);
      if (name === "list")
        await expect(bound.fs.readdir(x)).rejects.toThrow(/not a directory/iu);
      await fs.rename(x, x + ".old");
      await fs.mkdir(x);
      await fs.writeFile(path.join(x, "wrong"), "new");
      const tool = name === "list" ? createListTool() : createGlobTool();
      await expect(
        tool.execute(
          { path: x, ...(name === "glob" && { pattern: "**" }) },
          { ...createFileTestContext(root), environment: bound },
        ),
      ).rejects.toThrow(/changed|directory/iu);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
it.each(["glob", "grep"])(
  "S2 local %s declares name exclusions even with visible hits",
  async (name) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "s2-scope-")),
    );
    try {
      await fs.mkdir(path.join(root, "foo", ".ohbaby"), { recursive: true });
      await fs.writeFile(
        path.join(root, "foo", ".ohbaby", "hidden"),
        "match sensitive",
      );
      await fs.writeFile(path.join(root, "visible"), "match");
      const env = createTestEnvironment({
        workdir: root,
        searchScope: { root, fsId: "local", exclude: [] },
      });
      const tool = name === "grep" ? createGrepTool() : createGlobTool();
      const result = await tool.execute(
        { path: root, pattern: name === "grep" ? "match" : "**" },
        { ...createFileTestContext(root), environment: env },
      );
      expect(result.output).toContain("visible");
      expect(result.output).not.toMatch(/hidden|sensitive/u);
      expect(result.output).toContain("excludes protected names");
      expect(result.metadata?.scanComplete).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("S2 asks for a retry if entries change while listing an approved directory", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "s2-retry-")),
  );
  try {
    const env = createTestEnvironment({
      workdir: root,
      fs: {
        ...localFiles,
        readdir: async (...args) => {
          const entries = await localFiles.readdir(...args);
          if (!entries.length)
            await fs.writeFile(path.join(root, "new"), "visible");
          return entries;
        },
      },
    });
    const access = await inspectFileAccess(env, root, "tree", false);
    if (!access) throw new Error("Missing approval");
    const bound = authorizedFiles(env, access, false);
    await expect(bound.fs.readdir(root)).rejects.toThrow(
      /directory changed.*retry/iu,
    );
    await expect(bound.fs.readdir(root)).resolves.toHaveLength(1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps the first failure when a home workspace repeats the config path", async () => {
  const failure = Object.assign(new Error("Drive constraint"), {
    code: "EACCES",
    origin: "constraint",
  });
  await expect(
    sensitiveResources(
      {
        id: "ssh",
        paths: { home: "/home", platform: "posix", caseSensitive: true },
        sensitiveLocations: () => ({ config: "/home/.ohbaby" }),
        targetPath: (path) => Promise.resolve(path),
        targetPaths(paths) {
          expect(paths.slice(0, 2)).toEqual(["/home/.ohbaby", "/home/.ohbaby"]);
          return Promise.resolve(
            paths.map((path, i) => (i === 0 ? { error: failure } : { path })),
          );
        },
      },
      [{ kind: "workspace", path: "/home" }],
    ),
  ).rejects.toBe(failure);
});
