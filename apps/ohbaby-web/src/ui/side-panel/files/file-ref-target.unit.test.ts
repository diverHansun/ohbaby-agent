import { describe, expect, it } from "vitest";
import {
  isFileLinkTarget,
  isInlineCodeFilePath,
  parseFileLinkTarget,
  resolveFileRefTarget,
  type FileRefScope,
} from "./file-ref-target.js";

const SCOPE: FileRefScope = {
  workspaceDirectory: "/Users/me/proj",
  sessionRootPath: "/Users/me/.ohbaby/sessions/s1/scratch",
};

describe("file-ref-target", () => {
  describe("resolveFileRefTarget (L1-L13a)", () => {
    it("L1: resolves an absolute path inside the workspace", () => {
      expect(resolveFileRefTarget("/Users/me/proj/src/app.ts", SCOPE)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "src/app.ts",
      });
    });

    it("L2: parses :line, :line:col, and #Lline suffixes", () => {
      for (const raw of [
        "/Users/me/proj/src/app.ts:42",
        "/Users/me/proj/src/app.ts:42:7",
        "/Users/me/proj/src/app.ts#L42",
      ]) {
        expect(resolveFileRefTarget(raw, SCOPE)).toEqual({
          kind: "in-root",
          root: "workspace",
          path: "src/app.ts",
          line: 42,
        });
      }
    });

    it("L3: resolves an absolute path inside session scratch", () => {
      expect(
        resolveFileRefTarget(
          "/Users/me/.ohbaby/sessions/s1/scratch/report.md",
          SCOPE,
        ),
      ).toEqual({
        kind: "in-root",
        root: "session",
        path: "report.md",
      });
    });

    it("L4: prefers the longest matching root when roots nest", () => {
      const nested: FileRefScope = {
        workspaceDirectory: "/Users/me/proj",
        sessionRootPath: "/Users/me/proj/.ohbaby/scratch",
      };
      expect(
        resolveFileRefTarget("/Users/me/proj/.ohbaby/scratch/notes.md", nested),
      ).toEqual({
        kind: "in-root",
        root: "session",
        path: "notes.md",
      });
      expect(
        resolveFileRefTarget("/Users/me/proj/src/index.ts", nested),
      ).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "src/index.ts",
      });
    });

    it("L5: marks paths outside both roots as outside and keeps the absolute path", () => {
      expect(resolveFileRefTarget("/etc/hosts", SCOPE)).toEqual({
        kind: "outside",
        path: "/etc/hosts",
      });
      expect(resolveFileRefTarget("/etc/hosts:10", SCOPE)).toEqual({
        kind: "outside",
        path: "/etc/hosts",
        line: 10,
      });
    });

    it("L6-L7: resolves relative paths against workspace when bound, otherwise session", () => {
      expect(resolveFileRefTarget("src/app.ts", SCOPE)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "src/app.ts",
      });
      expect(
        resolveFileRefTarget("report.md", {
          workspaceDirectory: null,
          sessionRootPath: SCOPE.sessionRootPath,
        }),
      ).toEqual({
        kind: "in-root",
        root: "session",
        path: "report.md",
      });
    });

    it("L8: rejects relative paths escaping the root via ..", () => {
      expect(parseFileLinkTarget("../other/a.ts")).toBeUndefined();
      expect(parseFileLinkTarget("src/../../a.ts")).toBeUndefined();
      expect(isFileLinkTarget("../other/a.ts")).toBe(false);
    });

    it("L9: rejects URI schemes, home shorthand, and page anchors", () => {
      for (const raw of [
        "file:///a.ts",
        "~/a.ts",
        "https://x.com/a.ts",
        "http://x.com/a.ts",
        "mailto:a@b",
        "#top",
        "javascript:alert(1)",
        "//cdn.example.com/a.ts",
      ]) {
        expect(parseFileLinkTarget(raw), raw).toBeUndefined();
        expect(isFileLinkTarget(raw), raw).toBe(false);
      }
    });

    it("L10: decodes URL-encoded spaces and unwraps angle brackets", () => {
      expect(resolveFileRefTarget("docs/My%20Notes.md", SCOPE)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "docs/My Notes.md",
      });
      expect(
        resolveFileRefTarget("</Users/me/proj/docs/My Notes.md>", SCOPE),
      ).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "docs/My Notes.md",
      });
    });

    it("L11: keeps # inside filenames when not a trailing #Lline", () => {
      expect(resolveFileRefTarget("src/a#b.ts", SCOPE)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "src/a#b.ts",
      });
    });

    it("L12: handles Windows drive letters case-insensitively with mixed slashes and :line", () => {
      const winScope: FileRefScope = {
        workspaceDirectory: "c:/repo",
        sessionRootPath: "C:\\Users\\me\\.ohbaby\\scratch",
      };
      expect(resolveFileRefTarget("C:\\repo\\a.ts:12", winScope)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "a.ts",
        line: 12,
      });
      expect(resolveFileRefTarget("D:\\other\\x.ts", winScope)).toEqual({
        kind: "outside",
        path: "D:/other/x.ts",
      });
    });

    it("L13: does not confuse a sibling directory sharing a string prefix", () => {
      expect(resolveFileRefTarget("/Users/me/proj2/a.ts", SCOPE)).toEqual({
        kind: "outside",
        path: "/Users/me/proj2/a.ts",
      });
    });

    it("L13a: parses bare filename with :line without treating it as a URI scheme", () => {
      expect(resolveFileRefTarget("app.ts:42", SCOPE)).toEqual({
        kind: "in-root",
        root: "workspace",
        path: "app.ts",
        line: 42,
      });
    });
  });

  describe("isInlineCodeFilePath (L14-L15)", () => {
    it("L14: accepts standalone file paths and filename:line", () => {
      for (const candidate of [
        "src/app.ts",
        "app.ts:42",
        "README.md",
        "/Users/me/proj/src/app.ts:12",
        "C:\\repo\\a.ts:12",
        ".gitignore",
      ]) {
        expect(isInlineCodeFilePath(candidate), candidate).toBe(true);
      }
    });

    it("L15: rejects commands, expressions, globs, versions, and URLs", () => {
      for (const candidate of [
        "npm run build",
        "a = b",
        "{x}",
        "*.ts",
        "v1.2",
        "https://x.com",
        "https://x.com/a.ts",
        "file:///a.ts",
        "~/notes.md",
        "../escape.ts",
        "foo()",
        "a,b.ts",
      ]) {
        expect(isInlineCodeFilePath(candidate), candidate).toBe(false);
      }
    });

    it("L14a: accepts known filenames, dotfiles, and bracketed route paths", () => {
      for (const candidate of [
        "Makefile",
        "docker/Dockerfile",
        "LICENSE",
        "yarn.lock",
        ".env.local",
        ".eslintrc.json",
        ".github/workflows/ci.yml",
        "logs/server.log",
        "assets/Logo.PNG",
        "app/[id]/page.tsx",
        "app/(auth)/login.tsx:8",
        "@scope/pkg/index.js",
      ]) {
        expect(isInlineCodeFilePath(candidate), candidate).toBe(true);
      }
    });

    it("L15a: rejects slash words, member access, and slash commands", () => {
      for (const candidate of [
        "/help",
        "/api/sessions",
        "TCP/IP",
        "and/or",
        "a/b",
        "input/output",
        "origin/main",
        "application/json",
        "2024/11/29",
        "@types/node",
        "ohbaby-sdk/client",
        "s/foo/bar/g",
        "src/components",
        "process.env",
        "react.useState",
        "Math.max",
        "Array.from",
        "console.log",
        "mutex.lock",
        "axios.patch",
        "schema.properties",
        ".then",
        ".ts",
        ".ohb-md-image",
        "example.com",
        "arr[0].ts",
        "import(./a.ts)",
        "node.js",
        "Next.js",
        "res.json",
        "response.json",
      ]) {
        expect(isInlineCodeFilePath(candidate), candidate).toBe(false);
      }
      // A folder or a line number says these are files.
      for (const candidate of [
        "lib/express.js",
        "./node.js",
        "res.json:4",
        "data.json",
      ]) {
        expect(isInlineCodeFilePath(candidate), candidate).toBe(true);
      }
    });
  });
});

it("sends an absolute path to the deepest selected folder that holds it", () => {
  const scope = {
    workspaceDirectory: "/w/a",
    additionalWorkspaceDirectories: ["/w/b", "/w/a/packages/sdk"],
  };
  expect(resolveFileRefTarget("/w/b/src/x.ts", scope)).toMatchObject({
    root: "workspace",
    workspace: "/w/b",
    path: "src/x.ts",
  });
  expect(resolveFileRefTarget("/w/a/packages/sdk/x.ts", scope)).toMatchObject({
    workspace: "/w/a/packages/sdk",
    path: "x.ts",
  });
  expect(resolveFileRefTarget("/w/a/x.ts", scope)).not.toHaveProperty(
    "workspace",
  );
});
