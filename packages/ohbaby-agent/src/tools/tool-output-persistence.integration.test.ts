import { createTestEnvironment } from "../execution/testing.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Tool,
  ToolCommandContext,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";
import type { TrustedRoot } from "../sandbox/trusted-roots.js";
import type { SearchProvider } from "../services/search-providers/index.js";
import { createMcpResourceTool } from "../mcp/integration/resource-prompt-tools.js";
import { createBuiltinTools } from "./builtin.js";
import { createToolScheduler } from "../core/tool-scheduler/index.js";
import { createBus } from "../bus/index.js";
import { createListTool } from "./list.js";
import { createGlobTool } from "./glob.js";
import { createWebTools } from "./web.js";

describe("tool display output persistence", () => {
  let root: string;
  let workspace: string;
  let storage: string;
  let context: ToolExecutionContext;
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "ohbaby-tool-output-")),
    );
    workspace = path.join(root, "workspace");
    storage = path.join(root, "owner-session");
    await fs.mkdir(workspace);
    await fs.mkdir(storage);
    context = {
      callId: "../../same-call",
      messageId: "message",
      sessionId: "child-session",
      signal: new AbortController().signal,
      environment: createTestEnvironment({
        workdir: workspace,
        resolvePath: (value): string => path.resolve(workspace, value),
        resolvePathForExisting: (value): Promise<string> =>
          fs.realpath(path.resolve(workspace, value)),
        resolvePathForWrite: (value): Promise<string> =>
          Promise.resolve(path.resolve(workspace, value)),
        resolveCommandContext: (): ToolCommandContext => ({
          kind: "host-local",
          cwd: workspace,
        }),
        trustedRoots: (): readonly TrustedRoot[] => [
          { kind: "session-storage", path: storage },
        ],
      }),
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function executeAfterOwnerRead(
    tool: Tool,
    params: Record<string, unknown>,
  ): Promise<ToolExecutionResult> {
    const directory = path.join(storage, "tool-results");
    await fs.mkdir(directory);
    const marker = path.join(directory, "prior.txt");
    await fs.writeFile(marker, "previous result");
    const scheduler = createToolScheduler({
      bus: createBus(),
      permission: { ask: () => Promise.resolve("once") },
    });
    for (const builtin of createBuiltinTools()) scheduler.register(builtin);
    scheduler.register(tool);
    const request = {
      sessionId: context.sessionId,
      runId: "run",
      messageId: context.messageId,
      environment: context.environment,
    };
    const read = await scheduler.execute({
      ...request,
      callId: "prior",
      toolName: "read",
      params: { file_path: marker },
    });
    expect(read.output).toBe("1: previous result");
    const result = await scheduler.execute({
      ...request,
      callId: "next",
      toolName: tool.name,
      params,
    });
    expect(result.status).toBe("success");
    return result;
  }

  function savedPath(result: ToolExecutionResult): string {
    expect(result.metadata?.outputFile).toMatchObject({ status: "full" });
    const file = (result.metadata?.outputFile as { path: string }).path;
    expect(path.dirname(file)).toBe(path.join(storage, "tool-results"));
    expect(result.output).toContain(file);
    expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(65_536);
    return file;
  }
  it("saves an MCP image snapshot and the adjacent binary resource byte-for-byte in owner storage", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);
    const tool = createMcpResourceTool({
      readResource: () =>
        Promise.resolve({
          contents: [
            {
              uri: "memo://picture",
              mimeType: "image/png",
              blob: png,
            },
            {
              uri: "memo://../invalid.pdf",
              mimeType: "application/pdf",
              blob: pdf.toString("base64"),
            },
          ],
        }),
    });
    const result = await executeAfterOwnerRead(tool, {
      server: "docs",
      uri: "memo://files",
    });
    const dir = path.join(storage, "tool-results");
    const files = await fs.readdir(dir);
    expect(files).toContain("images");
    const pdfFiles = files.filter((name) => name.endsWith(".pdf"));
    expect(pdfFiles).toHaveLength(1);
    const file = path.join(dir, pdfFiles[0]);
    const snapshot = result.media?.[0];
    if (!snapshot) throw new Error("Expected an MCP image snapshot");
    expect(path.dirname(snapshot.path)).toBe(path.join(dir, "images"));
    expect(snapshot.mimeType).toBe("image/png");
    expect(await fs.readFile(snapshot.path)).toEqual(
      Buffer.from(png, "base64"),
    );
    expect(path.extname(file)).toBe(".pdf");
    expect(await fs.readFile(file)).toEqual(pdf);
    if (process.platform !== "win32")
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(result.output).toBe(
      `[Media: ${snapshot.path}]\n[Binary resource saved: ${file}]`,
    );
  });
  it("saves list's acquired entries before display clipping, without overriding its entry limit", async () => {
    const names = Array.from(
      { length: 350 },
      (_, index) => `${String(index).padStart(3, "0")}-${"路".repeat(67)}`,
    );
    await Promise.all(
      names.map((name) => fs.writeFile(path.join(workspace, name), "")),
    );
    const tool = createListTool();
    const first = await tool.execute({ limit: 340 }, context);
    const second = await tool.execute({ limit: 340 }, context);
    const firstPath = savedPath(first);
    expect(savedPath(second)).not.toBe(firstPath);
    expect(await fs.readFile(firstPath, "utf8")).toBe(
      names.slice(0, 340).join("\n") + "\n... (10 more entries)",
    );
    expect(first.metadata).toMatchObject({
      truncated: true,
      displayLimited: true,
    });
    if (process.platform !== "win32") {
      expect((await fs.stat(firstPath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.dirname(firstPath))).mode & 0o777).toBe(0o700);
    }
  });
  it("saves glob's collected paths and retains the scan-incomplete notice", async () => {
    const directory = Array.from(
      { length: 4 },
      (_, i) => `${String(i)}${"路".repeat(66)}`,
    ).join("/");
    await fs.mkdir(path.join(workspace, directory), { recursive: true });
    const names = Array.from(
      { length: 95 },
      (_, i) => `${directory}/${String(i).padStart(2, "0")}.txt`,
    );
    await Promise.all(
      names.map((name) => fs.writeFile(path.join(workspace, name), "")),
    );
    const result = await createGlobTool().execute(
      { pattern: "**/*.txt", limit: 90 },
      context,
    );
    const notice =
      "\n\nGlob incomplete (match-limit). Narrow the pattern or search root.";
    expect(await fs.readFile(savedPath(result), "utf8")).toBe(
      names.slice(0, 90).join("\n") + notice,
    );
    expect(result.output).toContain(notice);
    expect(result.metadata).toMatchObject({
      scanComplete: false,
      displayLimited: true,
      stopReason: "match-limit",
    });
  });
  it(
    "clips 100 glob and list previews only for the explicit owner root",
    { timeout: 30000 },
    async () => {
      const directory = path.join(storage, "tool-results");
      await fs.mkdir(directory);
      const names = Array.from(
        { length: 350 },
        (_, i) => String(i).padStart(3, "0") + "A".repeat(182),
      );
      for (const parent of [directory, workspace]) {
        await Promise.all(
          names.map((name) => fs.writeFile(path.join(parent, name), "")),
        );
      }
      const scheduler = createToolScheduler({ bus: createBus() });
      for (const tool of createBuiltinTools()) scheduler.register(tool);
      const expectedNotice =
        "Output truncated to fit the context limit; not saved to a new file because it already comes from tool-results/. Narrow your grep/glob/list target or page the file with read(file_path, offset, limit).";
      for (let i = 0; i < 100; i++) {
        const toolName = i % 2 === 0 ? "glob" : "list";
        const request = {
          sessionId: "child",
          messageId: "m",
          callId: String(i),
          toolName,
          environment: context.environment,
          params: { path: directory, pattern: "*", limit: 350 },
        };
        const bounded = await scheduler.execute(request);
        expect(bounded.status).toBe("success");
        expect(bounded.metadata).toMatchObject({ displayLimited: true });
        expect(bounded.metadata?.outputFile).toBeUndefined();
        expect(bounded.output?.endsWith("\n\n" + expectedNotice)).toBe(true);
        expect(Buffer.byteLength(bounded.output ?? "")).toBeLessThanOrEqual(
          65536,
        );
      }
      expect((await fs.readdir(directory)).sort()).toEqual(names);
      for (const toolName of ["glob", "list"]) {
        // An ignored alias does not turn an omitted search root into an exempt call.
        const result = await scheduler.execute({
          sessionId: "child",
          messageId: "m",
          callId: "ordinary-" + toolName,
          toolName,
          environment: context.environment,
          params: { file_path: directory, limit: 350, pattern: "*" },
        });
        expect(result.status).toBe("success");
        expect(await fs.readFile(savedPath(result), "utf8")).toContain(
          names[349],
        );
      }
    },
  );
  it("replaces the display note when adding metadata pushes a list preview past the outer limit", async () => {
    const dir = path.join(storage, "tool-results");
    await fs.mkdir(dir);
    const names = Array.from(
      { length: 350 },
      (_, i) => String(i).padStart(3, "0") + "路".repeat(65),
    );
    await Promise.all(
      names.map((name) => fs.writeFile(path.join(dir, name), "")),
    );
    const scheduler = createToolScheduler({ bus: createBus() });
    for (const tool of createBuiltinTools()) scheduler.register(tool);
    const result = await scheduler.execute({
      sessionId: "s",
      messageId: "m",
      callId: "double",
      toolName: "list",
      params: { path: dir, limit: 350 },
      environment: context.environment,
    });
    expect(result.metadata?.displayLimited).toBe(true);
    expect(result.output).toContain("this read already targets tool-results/");
    expect(result.output?.split("not saved to a new file")).toHaveLength(2);
    expect(Buffer.byteLength(result.output ?? "")).toBeLessThanOrEqual(32768);
    expect((await fs.readdir(dir)).sort()).toEqual(names);
  });
  it.each(["web_search", "web_fetch"])(
    "saves %s provider-acquired content exactly",
    async (name) => {
      const content = "中".repeat(30_000) + "\n[provider limit reached]";
      const provider: SearchProvider = {
        id: "fixture",
        search: vi.fn(() =>
          Promise.resolve([
            { title: "Fixture", url: "https://example.com", content },
          ]),
        ),
        fetch: vi.fn(() =>
          Promise.resolve([
            { url: "https://example.com", success: true, content },
          ]),
        ),
      };
      const tool = createWebTools({
        createProvider: () => provider,
        loadConfig: () => ({ providerId: "fixture", apiKey: "fixture" }),
      }).find((tool) => tool.name === name);
      if (!tool) throw new Error("Missing web tool");
      const result = await executeAfterOwnerRead(
        tool,
        name === "web_search"
          ? { query: "fixture" }
          : { urls: ["https://example.com"] },
      );
      expect(await fs.readFile(savedPath(result), "utf8")).toBe(
        (name === "web_search"
          ? "1. [Fixture](https://example.com)\n"
          : "## https://example.com\n") + content,
      );
    },
  );
  it("leaves short output unchanged and does not prepare files", async () => {
    await fs.writeFile(path.join(workspace, "one.txt"), "");
    expect((await createListTool().execute({}, context)).output).toBe(
      "one.txt",
    );
    expect(await fs.readdir(storage)).toEqual([]);
  });
  it("reports a capped web output as partial rather than a full acquired result", async () => {
    const provider: SearchProvider = {
      id: "fixture",
      search: vi.fn(() =>
        Promise.resolve([
          {
            title: "Fixture",
            url: "https://example.com",
            content: "x".repeat(10_485_761),
          },
        ]),
      ),
      fetch: vi.fn(),
    };
    const tool = createWebTools({
      createProvider: () => provider,
      loadConfig: () => ({ providerId: "fixture", apiKey: "fixture" }),
    })[0];
    const result = await tool.execute({ query: "fixture" }, context);
    expect(result.metadata?.outputFile).toMatchObject({
      status: "partial",
      reason: "size-limit",
    });
    expect(result.output).toContain("Partial output (10485760 bytes) saved");
    expect(result.output).not.toContain("Full output");
    const file = (result.metadata?.outputFile as { path: string }).path;
    const bytes = await fs.readFile(file);
    expect(bytes.length).toBe(10_485_760);
    expect(bytes.toString("utf8")).toContain("output truncated");
  });
  it.each(["missing-root", "redirected-directory"])(
    "reports %s honestly while retaining the displayed output",
    async (failure) => {
      const content = "a".repeat(40_000);
      const provider: SearchProvider = {
        id: "fixture",
        search: vi.fn(() =>
          Promise.resolve([
            { title: "Fixture", url: "https://example.com", content },
          ]),
        ),
        fetch: vi.fn(),
      };
      if (failure === "missing-root")
        context = { ...context, environment: undefined };
      else
        await fs.symlink(workspace, path.join(storage, "tool-results"), "dir");
      const tool = createWebTools({
        createProvider: () => provider,
        loadConfig: () => ({ providerId: "fixture", apiKey: "fixture" }),
      })[0];
      const result = await tool.execute({ query: "fixture" }, context);
      expect(result.output).toContain("[results truncated]");
      expect(result.output).toContain("could not be saved");
      expect(result.output).not.toContain("saved to");
      expect(result.metadata?.outputFile).toEqual({ status: "unavailable" });
      expect(await fs.readdir(workspace)).toEqual([]);
    },
  );
});
