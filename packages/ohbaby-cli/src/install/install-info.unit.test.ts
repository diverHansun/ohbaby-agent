import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCliPackageVersion } from "../package-version.js";
import { readInstallInfo } from "./install-info.js";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ohbaby-install-info-")));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("reports the install directory only for script installations", () => {
  const home = join(root, "data");
  vi.stubEnv("OHBABY_HOME", ` ${home} `);
  const common = { version: getCliPackageVersion(), arch: process.arch, home };
  const installDir = join(root, "install");
  expect(readInstallInfo({ kind: "script", installDir })).toEqual({
    ...common,
    kind: "script",
    installDir,
  });
  expect(readInstallInfo({ kind: "npm", prefix: root })).toEqual({
    ...common,
    kind: "npm",
  });
  // This checkout is not a managed installation.
  expect(readInstallInfo()).toEqual({ ...common, kind: "other" });
});

it("resolves the data directory by the same rules as the app", async () => {
  const home = join(root, "数据 目录");
  await mkdir(home);
  const link = join(root, "link");
  await symlink(home, link, "junction");
  vi.stubEnv("OHBABY_HOME", link);
  expect(readInstallInfo().home).toBe(home);
  vi.stubEnv("OHBABY_HOME", "relative/data");
  expect(() => readInstallInfo()).toThrow("absolute directory path");
  vi.stubEnv("OHBABY_HOME", " ");
  const fallback = join(homedir(), ".ohbaby");
  expect(readInstallInfo().home).toBe(
    await realpath(fallback).catch(() => fallback),
  );
});
