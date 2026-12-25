import { describe, expect, it } from "vitest";
import {
  absolutePath,
  ancestorDirs,
  folderName,
  parentDir,
  resolveAbsoluteLink,
  resolveLink,
} from "./file-paths.js";
import {
  type FilesTabState,
  shownPlace,
  shownRoot,
  watchTargets,
  withOpenedFile,
  withoutProject,
} from "./files-tab.js";

describe("file paths", () => {
  it("gives a root entry the empty parent, never a dot", () => {
    expect(parentDir("README.md")).toBe("");
    expect(parentDir("src/index.ts")).toBe("src");
    expect(ancestorDirs("a/b/c.ts")).toEqual(["a", "a/b"]);
    expect(ancestorDirs("c.ts")).toEqual([]);
  });

  it("names the project folder on POSIX and Windows", () => {
    expect(folderName("/Users/demo/ohbaby-agent")).toBe("ohbaby-agent");
    expect(folderName("/Users/demo/ohbaby-agent/")).toBe("ohbaby-agent");
    expect(folderName("C:\\work\\repo")).toBe("repo");
  });

  it("joins absolute paths with the root's own separator", () => {
    expect(absolutePath("/private/tmp/repo", "src/a.ts")).toBe(
      "/private/tmp/repo/src/a.ts",
    );
    expect(absolutePath("C:\\work\\repo", "src/a.ts")).toBe(
      "C:\\work\\repo\\src\\a.ts",
    );
    expect(absolutePath("/repo", "")).toBe("/repo");
  });

  it("resolves only relative links that stay inside the root", () => {
    expect(resolveLink("docs", "guide.md")).toBe("docs/guide.md");
    expect(resolveLink("docs", "../README.md#usage")).toBe("README.md");
    expect(resolveLink("docs", "./a%20b.md")).toBe("docs/a b.md");
    expect(resolveLink("", "../outside.md")).toBeUndefined();
    expect(resolveLink("docs", "https://example.com")).toBeUndefined();
    expect(resolveLink("docs", "#heading")).toBeUndefined();
    expect(resolveLink("docs", "/etc/hosts")).toBeUndefined();
    expect(resolveLink("docs", "sub/")).toBeUndefined();
  });

  it.each([
    ["c.md", "/a/b/c.md"],
    ["../x.md#L3", "/a/x.md"],
    ["./img/a%20b.png?v=1", "/a/b/img/a b.png"],
  ])(
    "resolves document-relative paths to absolute paths: %s",
    (href, target) => {
      expect(resolveAbsoluteLink("/a/b", href)).toBe(target);
    },
  );

  it.each([
    "https://example.com/x.md",
    "mailto:reader@example.com",
    "#heading",
    "docs/",
    "/some/file.md",
    String.raw`\outside.png`,
    String.raw`\\server\share\x.png`,
  ])("does not resolve non-file or rooted references: %s", (href) => {
    expect(resolveAbsoluteLink("/a/b", href)).toBeUndefined();
  });

  it("uses the Windows document directory's separator", () => {
    expect(
      resolveAbsoluteLink(String.raw`C:\proj\docs`, String.raw`..\x.md`),
    ).toBe(String.raw`C:\proj\x.md`);
  });
});

describe("Files tab state", () => {
  it("shows the session area when the chat has no project", () => {
    expect(shownRoot({ root: "workspace" }, false)).toBe("session");
    expect(shownRoot({}, true)).toBe("workspace");
    expect(shownRoot({ root: "session" }, true)).toBe("session");
  });

  it("opens a file by unfolding its folders without closing others", () => {
    const state = withOpenedFile(
      { expandedByRoot: { workspace: ["docs"] } },
      { root: "workspace", path: "src/ui/App.tsx" },
    );
    expect(state.preview).toEqual({
      root: "workspace",
      path: "src/ui/App.tsx",
    });
    expect(state.root).toBe("workspace");
    expect(state.narrowView).toBe("preview");
    expect(state.expandedByRoot?.workspace).toEqual(["docs", "src", "src/ui"]);
  });

  it("keeps the tree unchanged when opening a host file", () => {
    const tree: FilesTabState = {
      root: "session",
      expandedByRoot: { workspace: ["docs"], session: ["notes"] },
      selectedFolder: { root: "session", path: "notes" },
    };
    const state = withOpenedFile(tree, {
      root: "host",
      path: "/tmp/chart.png",
      line: 3,
    });

    expect(state).toMatchObject({
      ...tree,
      preview: { root: "host", path: "/tmp/chart.png", line: 3 },
      narrowView: "preview",
    });
    expect(watchTargets(state, "session")).toEqual([
      { root: "session", dir: "" },
      { root: "session", dir: "notes" },
    ]);
  });

  it("drops everything of the old project after a move or removal", () => {
    const state = withoutProject({
      preview: { root: "workspace", path: "a.ts" },
      expandedByRoot: { workspace: ["src"], session: ["notes"] },
      narrowView: "preview",
    });
    expect(state.preview).toBeUndefined();
    expect(state.narrowView).toBe("tree");
    expect(state.expandedByRoot).toEqual({ session: ["notes"] });
    const session = withoutProject({
      preview: { root: "session", path: "n.md" },
    });
    expect(session.preview).toEqual({ root: "session", path: "n.md" });
  });

  it("loses only the removed folder, then falls back to the primary or session files", () => {
    const state = withoutProject(
      {
        root: "workspace",
        workspace: "/b",
        preview: { root: "workspace", path: "x.ts", workspace: "/a" },
        expandedByRoot: { "/a": ["src"], "/b": ["lib"], session: ["notes"] },
      },
      new Set(["/b"]),
    );
    expect(state.workspace).toBeUndefined();
    expect(state.preview).toMatchObject({ workspace: "/a" });
    expect(state.expandedByRoot).toEqual({ "/a": ["src"], session: ["notes"] });
    expect(shownPlace(state, { workspaceDirectory: "/a" })).toEqual({
      root: "workspace",
      workspace: "/a",
    });
    expect(shownPlace(state, { workspaceDirectory: null })).toEqual({
      root: "session",
    });
  });

  it("watches the root, the preview's folder, then open folders shallow first", () => {
    const targets = watchTargets(
      {
        preview: { root: "workspace", path: "README.md" },
        expandedByRoot: {
          workspace: ["src/ui", "src", "docs", "hidden/inner"],
        },
      },
      "workspace",
    );
    expect(targets).toEqual([
      { root: "workspace", dir: "" },
      { root: "workspace", dir: "docs" },
      { root: "workspace", dir: "src" },
      { root: "workspace", dir: "src/ui" },
    ]);
  });

  it("caps the watch list at 64", () => {
    const dirs = Array.from({ length: 100 }, (_, index) => `d${String(index)}`);
    expect(
      watchTargets({ expandedByRoot: { session: dirs } }, "session"),
    ).toHaveLength(64);
    expect(
      watchTargets({ expandedByRoot: { session: dirs } }, "session", true),
    ).toHaveLength(101);
  });
});
