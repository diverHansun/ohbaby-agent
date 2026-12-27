import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { SessionMediaRef } from "../core/message/types.js";
import type { ToolExecutionEnvironment } from "../core/tool-scheduler/types.js";
import {
  resolveSessionStorageDir,
  TOOL_RESULTS_DIR,
} from "../paths/session-storage.js";
import { resolveOhbabyHome } from "../paths/ohbaby-home.js";
import { prepareToolOutputDirectory } from "./session-storage.js";

export type { SessionMediaRef } from "../core/message/types.js";

const extensions: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-matroska": "mkv",
};

function mediaDirectory(mimeType: string): string {
  if (mimeType.startsWith("image/")) return "images";
  if (mimeType.startsWith("audio/")) return "audio";
  if (mimeType.startsWith("video/")) return "video";
  throw new Error("Expected an image, audio or video MIME type");
}

/** Write once. The caller records the returned reference only after the file is closed. */
export async function writeSessionMedia(
  environment:
    | Pick<
        ToolExecutionEnvironment,
        "trustedRoots" | "approvedRead" | "assertCurrent"
      >
    | undefined,
  bytes: Buffer,
  mimeType: string,
): Promise<SessionMediaRef> {
  const check = (): void => {
    if (environment?.approvedRead) environment.assertCurrent?.();
  };
  check();
  const parent = await prepareToolOutputDirectory(environment);
  if (!parent) throw new Error("Session media storage is unavailable");
  const directory = path.join(parent, mediaDirectory(mimeType));
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  if ((await fs.realpath(directory)) !== directory)
    throw new Error("Invalid session media directory");
  const filename = path.join(
    directory,
    randomUUID() + "." + (extensions[mimeType] ?? "bin"),
  );
  check();
  const file = await fs.open(filename, "wx", 0o600);
  try {
    check();
    await file.writeFile(bytes);
    await file.close();
    check();
  } catch (error) {
    await file.close().catch(() => undefined);
    await fs.rm(filename, { force: true }).catch(() => undefined);
    throw error;
  }
  return { path: filename, mimeType, byteLength: bytes.length };
}

/** Forked messages retain their original references. Only read snapshots of this storage owner. */
export async function readSessionMedia(
  ref: SessionMediaRef,
  owner: string,
): Promise<Buffer> {
  const storage = resolveSessionStorageDir(owner, {
    environment: { OHBABY_HOME: await fs.realpath(resolveOhbabyHome()) },
  });
  const directory = path.join(
    storage,
    TOOL_RESULTS_DIR,
    mediaDirectory(ref.mimeType),
  );
  if (
    !/^[0-9a-f-]{36}\.[a-z0-9]+$/u.test(path.basename(ref.path)) ||
    path.dirname(ref.path) !== directory ||
    (await fs.realpath(ref.path)) !== ref.path
  )
    throw new Error("Snapshot is outside this session or has moved");
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await fs.open(ref.path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== ref.byteLength)
      throw new Error("Invalid session media snapshot");
    const actual = await fs.stat(ref.path);
    if (
      stat.dev !== actual.dev ||
      stat.ino !== actual.ino ||
      (await fs.realpath(ref.path)) !== ref.path
    )
      throw new Error("Session media snapshot changed");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw new Error("Session media snapshot changed");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}
