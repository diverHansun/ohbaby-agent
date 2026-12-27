import type { ToolExecutionContext } from "../core/tool-scheduler/types.js";
import { expect, it, vi } from "vitest";
import { createTestEnvironment } from "../execution/testing.js";
import type {
  FileInfo,
  WorkspaceFiles,
  WorkspaceSearch,
} from "../execution/types.js";
import { exclusionArgs, remoteSearchRules } from "../sandbox/search.js";
import { createGlobTool } from "./glob.js";
import { createGrepTool } from "./grep.js";
import { createListTool } from "./list.js";
import { createReadTool } from "./read.js";
import { createViewImageTool } from "./view-image.js";

const cpu = "/proc/cpuinfo";
const temp = "/sys/devices/virtual/thermal/thermal_zone0/temp";
const model = "/sys/firmware/devicetree/base/model";
const aliases = new Map([
  ["/work/cpu", cpu],
  ["/work/image.png", "/sys/kernel/stream"],
  ["/work/tree", "/sys/devices"],
]);
const directories = ["/", "/proc", "/sys", "/sys/devices"];

// No real path queries, I/O, subprocesses or session media in this fixture.
class Fixture {
  readonly context: ToolExecutionContext;
  private readonly resolve = (value: string): Promise<string> =>
    Promise.resolve(aliases.get(value) ?? value);
  private readonly info = (value: string): FileInfo => ({
    isFile: () => !directories.includes(value),
    isDirectory: () => directories.includes(value),
    isSymbolicLink: () => false,
    dev: 1,
    ino: 2,
    size: 0,
    mtimeMs: 0,
    version: ["1", "2", "0", "0", "0"],
  });
  readonly fs = {
    id: "remote",
    paths: { platform: "posix", caseSensitive: true, home: "/account" },
    realpath: this.resolve,
    targetPath: this.resolve,
    resourcePath: this.resolve,
    stat: (file): Promise<FileInfo> => Promise.resolve(this.info(file)),
    readdir: (): ReturnType<WorkspaceFiles["readdir"]> =>
      Promise.resolve([{ ...this.info(cpu), name: "cpuinfo" }]),
    readPage: vi.fn(),
    readSnapshot: vi.fn(),
    readBounded: vi.fn().mockRejectedValue(new Error("image bytes requested")),
    mkdir: vi.fn(),
    readWriteTarget: vi.fn(),
    writeAtomic: vi.fn(),
  } satisfies WorkspaceFiles;
  readonly grep = vi
    .fn<WorkspaceSearch["grep"]>()
    .mockImplementation(({ filter }) =>
      Promise.resolve({
        processExited: true,
        binaryFileCount: 0,
        restricted: filter?.restricted,
      }),
    );
  readonly glob = vi
    .fn<WorkspaceSearch["glob"]>()
    .mockImplementation((input) => {
      input.onPath("cpuinfo");
      return Promise.resolve({ processExited: true });
    });
  constructor(path: string, allowSensitive = true, platform = "linux") {
    const { fs, grep, glob, info } = this;
    const root = aliases.get(path) ?? path;
    const environment = createTestEnvironment({
      fs,
      workdir: "/work",
      platform,
      search: { supportsFilter: true, grep, glob },
      searchScope: { fsId: fs.id, root, allowSensitive, exclude: [] },
      approvedRead: {
        path: root,
        kind: info(root).isFile() ? "file" : "directory",
        identity: { dev: "1", ino: "2" },
        external: true,
      },
    });
    this.context = {
      callId: "c",
      messageId: "m",
      sessionId: "s",
      signal: new AbortController().signal,
      environment,
    };
  }
}

it.each([cpu, temp, model, "/proc/1/environ", "/work/cpu", "/work/image.png"])(
  "S5 rejects image content at %s even with sensitive access",
  async (file_path) => {
    const { context, fs } = new Fixture(file_path);
    await expect(
      createViewImageTool().execute({ file_path }, context),
    ).rejects.toThrow(/Linux system/);
    expect(fs.readBounded).not.toHaveBeenCalled();
    expect(fs.readSnapshot).not.toHaveBeenCalled();
  },
);

it.each([
  cpu,
  temp,
  model,
  "/proc/1/environ",
  "/work/cpu",
  "/work/image.png",
  "/proc",
  "/sys",
  "/work/tree",
])(
  "S5 rejects direct Grep at %s before dispatch in every output mode",
  async (path) => {
    const { context, grep, fs } = new Fixture(path);
    for (const output_mode of ["files", "count", "content"])
      await expect(
        createGrepTool().execute({ path, pattern: "x", output_mode }, context),
      ).rejects.toThrow(/Linux system/);
    expect(grep).not.toHaveBeenCalled();
    expect(fs.readSnapshot).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "S5 prunes Linux system trees before recursive content search (sensitive access %s)",
  async (allow) => {
    const { context, grep, fs } = new Fixture("/", allow);
    const result = await createGrepTool().execute(
      { path: "/", pattern: "x", include: "**/*" },
      context,
    );
    const filter = grep.mock.calls[0][0].filter;
    if (!filter) throw new Error("Missing recursive content filter");
    expect(remoteSearchRules(filter, fs.id, "/")?.excludeTrees).toEqual(
      expect.arrayContaining(["/proc", "/sys"]),
    );
    expect(exclusionArgs("/", filter)).toEqual(
      expect.arrayContaining(["!/proc", "!/sys"]),
    );
    expect(await filter.allowFile(cpu)).toBe(false);
    expect(await filter.allowFile(temp)).toBe(false);
    expect(await filter.allowFile("/work/temp")).toBe(true);
    expect(result.metadata?.restricted).toBe(true);
    expect(result.output).toContain("Restricted search scope");
  },
);

it("S5 preserves List and Glob names and the three explicit Read snapshots", async () => {
  const { context, glob } = new Fixture("/proc");
  expect(
    (await createListTool().execute({ path: "/proc" }, context)).output,
  ).toContain("cpuinfo");
  expect(
    (await createGlobTool().execute({ path: "/proc", pattern: "**" }, context))
      .output,
  ).toContain("cpuinfo");
  expect(glob.mock.calls[0][0].filter?.excludeTrees).not.toContain("/proc");
  for (const file_path of [cpu, temp, model]) {
    const sample = new Fixture(file_path);
    sample.fs.readSnapshot.mockResolvedValue({
      output: "sample",
      metadata: { snapshot: true },
    });
    expect(
      (await createReadTool().execute({ file_path }, sample.context)).output,
    ).toBe("sample");
    expect(sample.fs.readPage).not.toHaveBeenCalled();
  }
});

it.each([
  ["linux", "/work/cpuinfo"],
  ["linux", "/system/model"],
  ["darwin", cpu],
])(
  "S5 leaves ordinary %s paths such as %s on their existing readers",
  async (platform, path) => {
    const { context, grep, fs } = new Fixture(path, true, platform);
    await createGrepTool().execute({ path, pattern: "x" }, context);
    expect(grep).toHaveBeenCalledOnce();
    await expect(
      createViewImageTool().execute({ file_path: path }, context),
    ).rejects.toThrow("image bytes requested");
    expect(fs.readBounded).toHaveBeenCalledOnce();
  },
);
