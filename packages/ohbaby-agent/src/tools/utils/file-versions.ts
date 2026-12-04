import type { BigIntStats } from "node:fs";
import {
  isScopedSessionKeyForSession,
  scopedSessionKey,
  type ScopedSessionIdentity,
} from "../../utils/scoped-session.js";

export type FileVersion = [string, string, string, string, string];

export function fileVersion(stats: BigIntStats): FileVersion {
  return [
    String(stats.dev),
    String(stats.ino),
    String(stats.size),
    String(stats.mtimeNs),
    String(stats.ctimeNs),
  ];
}

export function assertFileVersion(
  path: string,
  actual: FileVersion,
  expected?: FileVersion,
): void {
  if (expected && expected.some((field, i) => field !== actual[i]))
    throw new Error(
      `File has changed since it was last observed: ${path}. Read it again before modifying it.`,
    );
}

export class FileVersions {
  private readonly scopes = new Map<string, Map<string, FileVersion>>();

  observed(
    scope: ScopedSessionIdentity,
    path: string,
  ): FileVersion | undefined {
    return this.scopes.get(scopedSessionKey(scope))?.get(path);
  }

  remember(
    scope: ScopedSessionIdentity,
    path: string,
    version: FileVersion | undefined,
  ): void {
    const key = scopedSessionKey(scope);
    if (!version) {
      this.scopes.get(key)?.delete(path);
      return;
    }
    let files = this.scopes.get(key);
    if (!files) {
      files = new Map();
      this.scopes.set(key, files);
    }
    files.set(path, version);
  }

  releaseScope(scope: ScopedSessionIdentity): void {
    this.scopes.delete(scopedSessionKey(scope));
  }

  releaseSession(sessionId: string): void {
    for (const key of this.scopes.keys())
      if (isScopedSessionKeyForSession(key, sessionId)) this.scopes.delete(key);
  }
}
