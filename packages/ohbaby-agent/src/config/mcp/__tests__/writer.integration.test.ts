import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getGlobalMcpConfigPath, getProjectMcpConfigPath } from "../loaders.js";
import * as writer from "../writer.js";
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "mcp-writer-"));
  vi.stubEnv("OHBABY_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { force: true, recursive: true });
});

it("writes unrelated servers and migrates or deletes one old entry without rewriting the others", async () => {
  const path = getGlobalMcpConfigPath();
  const legacy = {
    type: "sse",
    url: "https://example.com/events",
    headers: { Authorization: "old-secret" },
  };
  const disabled = { ...legacy, enabled: false };
  await mkdir(join(home, "mcp"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: { legacy, normal: { command: "node" }, disabled },
    }),
  );

  await expect(writer.readGlobalMcpServers()).resolves.toEqual([
    expect.objectContaining({ name: "normal" }),
  ]);
  await writer.updateGlobalMcpServer("normal", { trust: true });
  const beforeMigration = await readFile(path, "utf8");
  const saved = JSON.parse(beforeMigration) as {
    mcpServers: { legacy: unknown; disabled: unknown; normal: unknown };
  };
  expect(saved.mcpServers.normal).toMatchObject({ trust: true });
  expect(saved.mcpServers.legacy).toEqual(legacy);
  expect(saved.mcpServers.disabled).toEqual(disabled);
  for (const patch of [
    { transport: "http" },
    { transport: "http", url: legacy.url },
    { transport: "http", url: `${legacy.url}#fragment` },
    { transport: "http", url: "ftp://example.com/mcp" },
    { transport: "http", url: "file:///tmp/mcp" },
  ] as const) {
    await expect(
      writer.updateGlobalMcpServer("legacy", patch),
    ).rejects.toMatchObject({
      issues: [
        expect.objectContaining({
          path: ["url"],
          params: { reason: "mcp_legacy_sse" },
        }),
      ],
    });
    expect(await readFile(path, "utf8")).toBe(beforeMigration);
  }
  expect(Object.keys(saved.mcpServers)).toEqual([
    "legacy",
    "normal",
    "disabled",
  ]);
  await expect(
    writer.updateGlobalMcpServer("legacy", {
      transport: "http",
      url: "https://example.com/mcp",
    }),
  ).resolves.toMatchObject({ name: "legacy", headerKeys: ["Authorization"] });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
    mcpServers: {
      legacy: {
        type: "http",
        headers: legacy.headers,
        url: "https://example.com/mcp",
      },
      disabled,
    },
  });
  await writer.deleteGlobalMcpServer("disabled");
  expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty(
    "mcpServers.disabled",
  );
});

it("copies only valid shared fields and same-origin headers from the old entry", async () => {
  const path = getGlobalMcpConfigPath();
  const malformed = {
    type: "sse",
    url: "https://example.com/events",
    enabled: false,
    trust: true,
    timeout: 42_000,
    includeTools: ["read"],
    excludeTools: ["delete"],
    headers: { Authorization: "old-secret", Invalid: 7 },
    extra: { neverCopy: "ignored" },
  };
  await mkdir(join(home, "mcp"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: { malformed, unrelated: malformed },
    }),
  );

  await expect(
    writer.updateGlobalMcpServer("malformed", {
      transport: "http",
      url: "https://example.com/mcp",
      headers: { set: { "X-Api-Key": "new-secret" } },
    }),
  ).resolves.toMatchObject({
    enabled: false,
    trust: true,
    timeout: 42_000,
    includeTools: ["read"],
    excludeTools: ["delete"],
    headerKeys: ["Authorization", "X-Api-Key"],
  });
  const saved = JSON.parse(await readFile(path, "utf8")) as {
    mcpServers: { malformed: unknown; unrelated: unknown };
  };
  expect(saved.mcpServers.malformed).toEqual({
    type: "http",
    url: "https://example.com/mcp",
    enabled: false,
    trust: true,
    timeout: 42_000,
    includeTools: ["read"],
    excludeTools: ["delete"],
    headers: { Authorization: "old-secret", "X-Api-Key": "new-secret" },
  });
  expect(saved.mcpServers.unrelated).toEqual(malformed);
});

it.each([{ headers: "old-secret" }, { headers: ["old-secret"] }])(
  "drops malformed legacy header containers and uses an explicit patch",
  async ({ headers }) => {
    const path = getGlobalMcpConfigPath();
    await mkdir(join(home, "mcp"), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        mcpServers: {
          legacy: {
            type: "sse",
            url: "https://example.com/events",
            headers,
            enabled: "yes",
            timeout: 0,
            includeTools: [" "],
            excludeTools: ["delete"],
          },
        },
      }),
    );

    await expect(
      writer.updateGlobalMcpServer("legacy", {
        transport: "http",
        url: "https://example.com/mcp",
        headers: { set: { "X-Key": "new-secret" } },
      }),
    ).resolves.toMatchObject({
      enabled: true,
      headerKeys: ["X-Key"],
      excludeTools: ["delete"],
      timeout: 10_000,
    });
    expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty(
      "mcpServers.legacy.headers",
      { "X-Key": "new-secret" },
    );
  },
);

it("does not forward legacy headers to a different HTTP origin", async () => {
  const path = getGlobalMcpConfigPath();
  await mkdir(join(home, "mcp"), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      mcpServers: {
        legacy: {
          type: "sse",
          url: "https://old.example.com/events",
          headers: { Authorization: "old-secret" },
        },
      },
    }),
  );

  await expect(
    writer.updateGlobalMcpServer("legacy", {
      transport: "http",
      url: "https://new.example.com/mcp",
      headers: { set: { "X-Api-Key": "new-secret" } },
    }),
  ).resolves.toMatchObject({ headerKeys: ["X-Api-Key"] });
  expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty(
    "mcpServers.legacy.headers",
    { "X-Api-Key": "new-secret" },
  );
});

it("rejects new legacy SSE transport patches with the migration issue", () => {
  const result = writer.McpServerPatchSchema.safeParse({ transport: "sse" });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues).toEqual([
      expect.objectContaining({
        path: ["transport"],
        params: { reason: "mcp_legacy_sse" },
      }),
    ]);
  }
});

it.each([
  { transport: "stdio", command: "node" },
  { transport: "http", url: "https://example.com/mcp" },
  { transport: "http_streamable", url: "https://example.com/mcp" },
] as const)(
  "round-trips the optional $transport protocol setting",
  async (server) => {
    const configPath = getGlobalMcpConfigPath();
    await expect(
      writer.updateGlobalMcpServer("test", server),
    ).resolves.not.toHaveProperty("protocol");
    expect(JSON.parse(await readFile(configPath, "utf8"))).not.toHaveProperty(
      "mcpServers.test.protocol",
    );
    await expect(writer.readGlobalMcpServers()).resolves.toMatchObject([
      { name: "test" },
    ]);
    expect((await writer.readGlobalMcpServers())[0]).not.toHaveProperty(
      "protocol",
    );

    for (const protocol of ["auto", "2026-07-28", "legacy"] as const) {
      await expect(
        writer.updateGlobalMcpServer("test", { protocol }),
      ).resolves.toHaveProperty("protocol", protocol);
      expect(JSON.parse(await readFile(configPath, "utf8"))).toHaveProperty(
        "mcpServers.test.protocol",
        protocol,
      );
      expect((await writer.readGlobalMcpServers())[0]).toHaveProperty(
        "protocol",
        protocol,
      );
    }
    await expect(
      writer.updateGlobalMcpServer("test", { trust: true }),
    ).resolves.toHaveProperty("protocol", "legacy");
    expect(JSON.parse(await readFile(configPath, "utf8"))).toHaveProperty(
      "mcpServers.test.protocol",
      "legacy",
    );
  },
);

it.each(["2025-11-25", "unknown", null, 1])(
  "rejects invalid protocol patches (%s)",
  (protocol) => {
    const result = writer.McpServerPatchSchema.safeParse({ protocol });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues).toMatchObject([{ path: ["protocol"] }]);
  },
);

it("detects project overrides alongside historical entries", async () => {
  const project = join(home, "project");
  await mkdir(join(project, ".ohbaby", "mcp"), { recursive: true });
  await writeFile(
    getProjectMcpConfigPath(project),
    JSON.stringify({
      mcpServers: {
        override: { type: "stdio", command: "node" },
        legacy: { type: "sse", url: "https://example.com/events" },
      },
    }),
  );
  await expect(
    writer.globalMcpOverriddenIn("override", [project]),
  ).resolves.toEqual([project]);
});
it("merges concurrent different servers and credential patches without exposing values", async () => {
  await Promise.all([
    writer.updateGlobalMcpServer("one", {
      transport: "stdio",
      command: "node",
      args: ["keep"],
      env: { set: { TOKEN: "first-secret", KEEP: "keep-secret" } },
    }),
    writer.updateGlobalMcpServer("two", {
      transport: "http",
      url: "http://localhost:1",
      headers: {
        set: { Authorization: "header-secret", Other: "other-secret" },
      },
    }),
  ]);
  await writer.updateGlobalMcpServer("one", {
    enabled: false,
    env: { set: { TOKEN: "replacement" }, unset: ["KEEP"] },
  });
  await writer.updateGlobalMcpServer("two", { headers: { unset: ["Other"] } });
  const raw = JSON.parse(
    await readFile(join(home, "mcp/settings.json"), "utf8"),
  ) as {
    mcpServers: Record<
      string,
      {
        env: Record<string, string>;
        headers: Record<string, string>;
        command?: string;
      }
    >;
  };
  expect(raw.mcpServers.one).toMatchObject({
    enabled: false,
    env: { TOKEN: "replacement" },
    args: ["keep"],
  });
  expect(raw.mcpServers.one.env.KEEP).toBeUndefined();
  expect(raw.mcpServers.two.headers).toEqual({
    Authorization: "header-secret",
  });
  const publicList = await writer.readGlobalMcpServers();
  expect(publicList).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: "one",
        envKeys: ["TOKEN"],
        headerKeys: [],
      }),
      expect.objectContaining({ name: "two", headerKeys: ["Authorization"] }),
    ]),
  );
  expect(JSON.stringify(publicList)).not.toMatch(
    /replacement|header-secret|first-secret/,
  );
});
it("rejects invalid complete configs atomically and deletes only an existing global entry", async () => {
  await writer.updateGlobalMcpServer("one", {
    transport: "stdio",
    command: "node",
  });
  const before = await readFile(join(home, "mcp/settings.json"), "utf8");
  await expect(
    writer.updateGlobalMcpServer("one", {
      includeTools: ["sentinel-secret"],
      excludeTools: ["sentinel-secret"],
    }),
  ).rejects.toThrow();
  expect(await readFile(join(home, "mcp/settings.json"), "utf8")).toBe(before);
  await expect(writer.deleteGlobalMcpServer("missing")).rejects.toMatchObject({
    code: "MCP_SERVER_NOT_FOUND",
  });
  await writer.deleteGlobalMcpServer("one");
  expect(await writer.readGlobalMcpServers()).toEqual([]);
});
it("drops incompatible old transport fields while retaining common metadata", async () => {
  await writer.updateGlobalMcpServer("one", {
    transport: "stdio",
    command: "node",
    env: { set: { TOKEN: "secret" } },
    trust: true,
  });
  await writer.updateGlobalMcpServer("one", {
    transport: "http",
    url: "http://localhost:2",
  });
  const raw = JSON.parse(
    await readFile(join(home, "mcp/settings.json"), "utf8"),
  ) as {
    mcpServers: Record<
      string,
      {
        env: Record<string, string>;
        headers: Record<string, string>;
        command?: string;
      }
    >;
  };
  expect(raw.mcpServers.one).toMatchObject({
    type: "http",
    url: "http://localhost:2",
    trust: true,
  });
  expect(raw.mcpServers.one.env).toBeUndefined();
  expect(raw.mcpServers.one.command).toBeUndefined();
});
it("masks credential arguments in settings responses while preserving executable arguments", async () => {
  const args = [
    "server.js",
    "--api-key",
    "pair-sentinel",
    "--access-token=inline-sentinel",
    "--header",
    "Authorization: Bearer header-sentinel",
    "--headers=X-Api-Key: second-header-sentinel",
    "-H",
    "Authorization: Basic short-header-sentinel",
    "--port",
    "8080",
    "--debug",
    "1",
    "--config=prefix-env-sentinel-suffix",
  ];
  const updated = await writer.updateGlobalMcpServer("arguments", {
    transport: "stdio",
    command: "node",
    args,
    env: { set: { API_KEY: "env-sentinel", PORT: "8080", DEBUG: "1" } },
  });
  for (const projected of [updated, ...(await writer.readGlobalMcpServers())]) {
    expect(projected.args).toEqual([
      "server.js",
      "--api-key",
      "[REDACTED]",
      "--access-token=[REDACTED]",
      "--header",
      "[REDACTED]",
      "--headers=[REDACTED]",
      "-H",
      "[REDACTED]",
      "--port",
      "8080",
      "--debug",
      "1",
      "--config=prefix-[REDACTED]-suffix",
    ]);
    expect(JSON.stringify(projected)).not.toContain("sentinel");
  }
  const saved: unknown = JSON.parse(
    await readFile(join(home, "mcp/settings.json"), "utf8"),
  );
  expect(saved).toMatchObject({ mcpServers: { arguments: { args } } });
});
it.each([
  "server --token audit-secret --port 8080",
  'server --api-key "audit-secret" --port 8080',
  "server --api-key 'audit secret' --port 8080",
  'server --api-key="audit secret" --port 8080',
  "server --header='Authorization: Basic audit-secret' --port 8080",
  'server --headers="X-Custom-Auth: audit secret" --port 8080',
  "server --header=X-Custom-Auth:audit-secret --port 8080",
  "server --headers=X-Custom-Auth:audit-secret --port 8080",
  "server -H 'Authorization: Bearer audit-secret' --port 8080",
  "server -H 'Authorization: Basic audit-secret' --port 8080",
  "server -H'Authorization: Basic audit-secret' --port 8080",
  'server -H"X-Custom-Auth: audit secret" --port 8080',
  "server -HX-Custom-Auth:audit-secret --port 8080",
])(
  "masks credentials in a shell command argument without changing its execution: %s",
  async (script) => {
    const args = ["-c", script];
    const updated = await writer.updateGlobalMcpServer("shell", {
      transport: "stdio",
      command: "sh",
      args,
    });
    for (const projected of [
      updated,
      ...(await writer.readGlobalMcpServers()),
    ]) {
      expect(JSON.stringify(projected)).not.toMatch(/audit|secret/);
      expect(projected.args?.[1]).toContain("--port 8080");
    }
    const saved: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(saved).toMatchObject({
      mcpServers: { shell: { command: "sh", args } },
    });
  },
);
it.each([
  "https://user-sentinel:password-sentinel@example.test/mcp?%74oken=encoded%2Dsentinel&topic=news",
  "--url=https://credential-sentinel@example.test/mcp?api_key=query-sentinel&topic=news",
])(
  "masks parsed URL credentials in arguments without changing the executable value: %s",
  async (argument) => {
    const args = ["server.js", argument];
    const updated = await writer.updateGlobalMcpServer("argument-url", {
      transport: "stdio",
      command: "node",
      args,
    });
    for (const projected of [
      updated,
      ...(await writer.readGlobalMcpServers()),
    ]) {
      expect(JSON.stringify(projected)).not.toContain("sentinel");
      expect(projected.args?.[1]).toContain("topic=news");
      expect(projected.args?.[0]).toBe("server.js");
    }
    const saved: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(saved).toMatchObject({ mcpServers: { "argument-url": { args } } });
  },
);
it.each([
  "https://credential-sentinel@example.test/search?topic=news",
  "https://example.test/search?%74oken=credential%2Dsentinel&topic=news",
])(
  "redacts parsed MCP URL credentials on write and read without changing saved %s",
  async (url) => {
    const updated = await writer.updateGlobalMcpServer("url", {
      transport: "http",
      url,
      enabled: false,
    });
    const read = await writer.readGlobalMcpServers();
    for (const projected of [updated, ...read]) {
      expect(JSON.stringify(projected)).not.toMatch(
        /credential(?:-|%2D)sentinel/i,
      );
      expect(new URL(projected.url ?? "").searchParams.get("topic")).toBe(
        "news",
      );
    }
    const saved: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(saved).toMatchObject({ mcpServers: { url: { url } } });
  },
);
it.each([
  "https://example.test/mcp?auth=prefix-header-sentinel-suffix&topic=news",
  "https://example.test/mcp?auth=prefix-header%2Dsentinel-suffix&topic=news",
])(
  "masks known header secrets inside arbitrary decoded URL parameter values on PUT and GET: %s",
  async (url) => {
    const updated = await writer.updateGlobalMcpServer("known-secret", {
      transport: "http",
      url,
      enabled: false,
      headers: { set: { "X-Api-Key": "header-sentinel" } },
    });
    for (const projected of [
      updated,
      ...(await writer.readGlobalMcpServers()),
    ]) {
      expect(JSON.stringify(projected)).not.toMatch(/header(?:-|%2D)sentinel/i);
      const publicUrl = new URL(projected.url ?? "");
      expect(publicUrl.searchParams.get("auth")).toBe(
        "prefix-[REDACTED]-suffix",
      );
      expect(publicUrl.searchParams.get("topic")).toBe("news");
    }
    const saved: unknown = JSON.parse(
      await readFile(join(home, "mcp/settings.json"), "utf8"),
    );
    expect(saved).toMatchObject({
      mcpServers: {
        "known-secret": { url, headers: { "X-Api-Key": "header-sentinel" } },
      },
    });
  },
);
