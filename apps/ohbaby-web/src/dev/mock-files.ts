import type {
  DirectoryEntry,
  DirectoryListing,
  FileRoot,
  UiSessionFileScope,
} from "ohbaby-sdk";
import type {
  FilePreviewContent,
  PreviewRoot,
  SessionFilesApi,
} from "../api/daemon/session-files.js";

const WORKSPACE_DIRECTORY = "/Users/demo/ohbaby-agent";
const WORKSPACE_LABEL = "ohbaby-agent";
const FILE_GENERATION = "mock-gen-1";

const minutesAgoMs = (minutes: number): number => Date.now() - minutes * 60_000;

const WORKSPACE_README = `# ohbaby-agent

Dual-workspace mock project tree for the browser dev preview.

- Browse workspace directories and session scratch files
- Preview text, markdown, images and binary notices
`;

const WORKSPACE_TS = `export interface WorkspaceEntry {
  readonly path: string;
  readonly kind: "file" | "directory" | "symlink";
}

export function describeWorkspace(name: string): string {
  return \`Workspace: \${name}\`;
}
`;

const WORKSPACE_NOTES = `# Architecture notes

1. Workspace and session scratch stay strictly separated.
2. External symlinks pointing outside the root are marked as \`outside\`.
`;

const REPORT = `# Session storage review

The scratch folder keeps notes, logs and reports **out of the workspace**.

## Findings

1. Reports over 50 KB are saved under \`subagents/\`.
2. Long tool output is saved under \`tool-results/\`.

| Area | Status |
| --- | --- |
| Permissions | Done |
| Files page | In review |

\`\`\`ts
const root = resolveSessionStorageRoot();
\`\`\`

> Files stay until the chat is deleted for good.
`;

const LOG = Array.from(
  { length: 60 },
  (_, index) =>
    `[${String(index).padStart(2, "0")}] vitest run packages/ohbaby-agent/src/services/session-storage.integration.test.ts — ok`,
).join("\n");

/** A gradient with a transparent spot, drawn on the fly so the checkerboard shows. */
function mockImage(): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 400;
  const context = canvas.getContext("2d");
  if (context) {
    // Brand tokens, so the mock keeps colors in the stylesheet.
    const token = (name: string): string =>
      getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const gradient = context.createLinearGradient(0, 0, 640, 400);
    gradient.addColorStop(0, token("--brand-by"));
    gradient.addColorStop(1, token("--brand-ba"));
    context.fillStyle = gradient;
    context.fillRect(0, 0, 640, 400);
    context.clearRect(440, 60, 140, 140);
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("mock image"));
    }, "image/png");
  });
}

type MockNode =
  | {
      readonly kind: "directory";
      readonly path: string;
      readonly modifiedAt: number;
    }
  | {
      readonly kind: "symlink";
      readonly path: string;
      readonly symlinkTargetKind: "file" | "directory" | "outside" | "broken";
      readonly modifiedAt: number;
    }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number;
      readonly payload:
        | { readonly kind: "text"; readonly text: string }
        | { readonly kind: "image" }
        | { readonly kind: "binary" };
    };

const WORKSPACE_NODES: readonly MockNode[] = [
  { kind: "directory", path: "apps", modifiedAt: minutesAgoMs(12) },
  { kind: "directory", path: "assets", modifiedAt: minutesAgoMs(35) },
  { kind: "directory", path: "docs", modifiedAt: minutesAgoMs(25) },
  {
    kind: "file",
    path: "README.md",
    size: WORKSPACE_README.length,
    modifiedAt: minutesAgoMs(5),
    payload: { kind: "text", text: WORKSPACE_README },
  },
  {
    kind: "symlink",
    path: "external-link",
    symlinkTargetKind: "outside",
    modifiedAt: minutesAgoMs(90),
  },
  {
    kind: "file",
    path: "apps/index.ts",
    size: WORKSPACE_TS.length,
    modifiedAt: minutesAgoMs(12),
    payload: { kind: "text", text: WORKSPACE_TS },
  },
  {
    kind: "file",
    path: "docs/notes.md",
    size: WORKSPACE_NOTES.length,
    modifiedAt: minutesAgoMs(25),
    payload: { kind: "text", text: WORKSPACE_NOTES },
  },
  {
    kind: "file",
    path: "assets/preview.png",
    size: 48_200,
    modifiedAt: minutesAgoMs(35),
    payload: { kind: "image" },
  },
  {
    kind: "file",
    path: "assets/bundle.bin",
    size: 256_000,
    modifiedAt: minutesAgoMs(40),
    payload: { kind: "binary" },
  },
];

const SESSION_NODES: readonly MockNode[] = [
  { kind: "directory", path: "archive", modifiedAt: minutesAgoMs(180) },
  { kind: "directory", path: "notes", modifiedAt: minutesAgoMs(18) },
  { kind: "directory", path: "reports", modifiedAt: minutesAgoMs(42) },
  { kind: "directory", path: "screenshots", modifiedAt: minutesAgoMs(65) },
  {
    kind: "file",
    path: "build.log",
    size: LOG.length,
    modifiedAt: minutesAgoMs(3),
    payload: { kind: "text", text: LOG },
  },
  {
    kind: "file",
    path: "notes/plan.txt",
    size: 412,
    modifiedAt: minutesAgoMs(18),
    payload: {
      kind: "text",
      text: "1. Read the backend routes\n2. Add the Files page\n3. Review in the browser\n",
    },
  },
  {
    kind: "file",
    path: "reports/session-storage-review.md",
    size: REPORT.length,
    modifiedAt: minutesAgoMs(42),
    payload: { kind: "text", text: REPORT },
  },
  {
    kind: "file",
    path: "screenshots/panel.png",
    size: 1_284_000,
    modifiedAt: minutesAgoMs(65),
    payload: { kind: "image" },
  },
  {
    kind: "file",
    path: "archive/results.zip",
    size: 3_400_000,
    modifiedAt: minutesAgoMs(180),
    payload: { kind: "binary" },
  },
];

function nodesFor(root: FileRoot): readonly MockNode[] {
  return root === "workspace" ? WORKSPACE_NODES : SESSION_NODES;
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

function sessionRootPath(sessionId: string): string {
  return `/Users/demo/.ohbaby/sessions/${sessionId}/scratch`;
}

function codedError(code: string, message: string, status: number): Error {
  return Object.assign(new Error(message), { code, status });
}

function toDirectoryEntry(node: MockNode): DirectoryEntry {
  if (node.kind === "directory") {
    return {
      name: baseName(node.path),
      path: node.path,
      kind: "directory",
      size: 0,
      modifiedAt: node.modifiedAt,
    };
  }
  if (node.kind === "symlink") {
    return {
      name: baseName(node.path),
      path: node.path,
      kind: "symlink",
      symlinkTargetKind: node.symlinkTargetKind,
      size: 0,
      modifiedAt: node.modifiedAt,
    };
  }
  return {
    name: baseName(node.path),
    path: node.path,
    kind: "file",
    size: node.size,
    modifiedAt: node.modifiedAt,
  };
}

function findNode(root: PreviewRoot, path: string): MockNode | undefined {
  return root === "host"
    ? undefined
    : nodesFor(root).find((node) => node.path === path);
}

/** The mock has no daemon; one workspace tree and one scratch folder preview the page. */
export const mockSessionFiles: SessionFilesApi = {
  owner: () =>
    Promise.resolve({
      here: true,
      workspaceDirectory: WORKSPACE_DIRECTORY,
      additionalWorkspaceDirectories: [],
    }),

  scope(rootSessionId): Promise<UiSessionFileScope> {
    return Promise.resolve({
      sessionId: rootSessionId,
      workspaceBound: true,
      workspaceDirectory: WORKSPACE_DIRECTORY,
      fileGeneration: FILE_GENERATION,
      sessionRootPath: sessionRootPath(rootSessionId),
    });
  },

  list(request): Promise<DirectoryListing> {
    const nodes = nodesFor(request.root);
    if (request.path !== "") {
      const target = nodes.find((node) => node.path === request.path);
      if (!target) {
        return Promise.reject(
          codedError("FILE_NOT_FOUND", "Directory not found", 404),
        );
      }
      if (target.kind === "symlink" && target.symlinkTargetKind === "outside") {
        return Promise.reject(
          codedError(
            "PATH_OUTSIDE_ROOT",
            "Path is redirected outside its root",
            403,
          ),
        );
      }
      if (target.kind !== "directory") {
        return Promise.reject(
          codedError("FILE_NOT_FOUND", "Not a directory", 404),
        );
      }
    }
    const entries = nodes
      .filter((node) => parentDir(node.path) === request.path)
      .map(toDirectoryEntry);
    return Promise.resolve({
      root: request.root,
      dir: request.path,
      workspaceBound: true,
      fileGeneration: request.fileGeneration || FILE_GENERATION,
      rootLabel: request.root === "session" ? "Session" : WORKSPACE_LABEL,
      rootPath:
        request.root === "session"
          ? sessionRootPath(request.rootSessionId)
          : WORKSPACE_DIRECTORY,
      entries,
      truncated: false,
    });
  },

  async read(request): Promise<FilePreviewContent> {
    const node = findNode(request.root, request.path);
    if (!node) throw codedError("FILE_NOT_FOUND", "File not found", 404);
    if (node.kind === "symlink" && node.symlinkTargetKind === "outside") {
      throw codedError(
        "PATH_OUTSIDE_ROOT",
        "Path is redirected outside its root",
        403,
      );
    }
    if (node.kind !== "file") {
      throw codedError("FILE_NOT_FOUND", "File not found", 404);
    }
    const fileGeneration = request.fileGeneration || FILE_GENERATION;
    if (node.payload.kind === "text") {
      return {
        kind: "text",
        fileGeneration,
        path: node.path,
        size: node.size,
        modifiedAt: node.modifiedAt,
        text: node.payload.text,
      };
    }
    if (node.payload.kind === "binary") {
      return {
        kind: "binary",
        fileGeneration,
        path: node.path,
        size: node.size,
        modifiedAt: node.modifiedAt,
      };
    }
    const blob = await mockImage();
    return {
      kind: "image",
      fileGeneration,
      path: node.path,
      mimeType: "image/png",
      size: blob.size,
      modifiedAt: node.modifiedAt,
      url: URL.createObjectURL(blob),
    };
  },

  async download(request) {
    const node = findNode(request.root, request.path);
    if (!node) throw codedError("FILE_NOT_FOUND", "File not found", 404);
    if (node.kind === "symlink" && node.symlinkTargetKind === "outside") {
      throw codedError(
        "PATH_OUTSIDE_ROOT",
        "Path is redirected outside its root",
        403,
      );
    }
    if (node.kind !== "file") {
      throw codedError("FILE_NOT_FOUND", "File not found", 404);
    }
    let blob: Blob;
    if (node.payload.kind === "text") {
      blob = new Blob([node.payload.text], {
        type: "application/octet-stream",
      });
    } else if (node.payload.kind === "image") {
      blob = await mockImage();
    } else {
      blob = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], {
        type: "application/octet-stream",
      });
    }
    return {
      blob,
      filename: baseName(node.path) || "download",
      fileGeneration: request.fileGeneration || FILE_GENERATION,
    };
  },

  watch() {
    return Promise.resolve({
      activeCount: 0,
      skippedMissing: [],
      rejected: [],
    });
  },

  open(request) {
    if (request.path === "") return Promise.resolve();
    const node = findNode(request.root, request.path);
    if (!node) {
      return Promise.reject(
        codedError("FILE_NOT_FOUND", "File not found", 404),
      );
    }
    if (node.kind === "symlink" && node.symlinkTargetKind === "outside") {
      return Promise.reject(
        codedError(
          "PATH_OUTSIDE_ROOT",
          "Path is redirected outside its root",
          403,
        ),
      );
    }
    return Promise.resolve();
  },

  openTargets() {
    return Promise.resolve({
      platform: "darwin",
      editors: [
        { id: "vscode", label: "VS Code" },
        { id: "grok-build", label: "Grok Build" },
      ],
      revealLabel: "Show in Finder",
    });
  },

  subscribe() {
    return () => undefined;
  },
};
