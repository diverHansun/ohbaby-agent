import path from "node:path";
import { createHostLocalEnvironment } from "../adapters/ui-runtime/host-local-environment.js";
import { createTestEnvironment } from "./testing.js";
import type { ToolExecutionEnvironment } from "./types.js";

// A POSIX shell policy fixture independent of the runner OS. Program identities
// are synthetic; workspace file metadata comes from the real fixture.
export function createPosixProgramTestEnvironment(
  workspace: string,
  names: readonly string[],
): ToolExecutionEnvironment {
  const host = createHostLocalEnvironment(workspace);
  const root = "/fixture";
  // The host resolves temp-directory aliases, so both sides of the
  // virtual path mapping must use that same canonical workspace.
  const hostRoot = path.dirname(host.workdir);
  const programs = names.map((name) => "/usr/bin/" + name);
  const contains = (file: string): boolean =>
    file === root || file.startsWith(root + "/");
  const native = (file: string): string =>
    path.join(hostRoot, path.posix.relative(root, file));
  const virtual = (file: string): string =>
    path.posix.join(root, ...path.relative(hostRoot, file).split(path.sep));
  const targetPath = (file: string): Promise<string> =>
    contains(file)
      ? host.fs.targetPath(native(file)).then(virtual)
      : Promise.resolve(file);
  return createTestEnvironment({
    workdir: path.posix.join(root, path.basename(host.workdir)),
    fs: {
      ...host.fs,
      id: "fixture-posix-programs",
      paths: { platform: "posix", home: "/home/fixture", caseSensitive: true },
      sensitiveLocations: () => ({}),
      targetPath,
      resourcePath: targetPath,
      realpath: (file) =>
        contains(file)
          ? host.fs.realpath(native(file)).then(virtual)
          : Promise.resolve(file),
      stat: (file, options) => {
        if (contains(file)) return host.fs.stat(native(file), options);
        const program = programs.indexOf(file);
        if (program >= 0)
          return Promise.resolve({
            isFile: () => true,
            isDirectory: () => false,
            isSymbolicLink: () => false,
            dev: 1,
            ino: program + 2,
            size: 10,
            mtimeMs: 0,
            version: ["1", String(program + 2), "10", "0", "0"],
          });
        return Promise.reject(
          Object.assign(new Error("Fixture path missing"), { code: "ENOENT" }),
        );
      },
    },
    process: {
      ...host.process,
      shellPath: "/bin/bash",
      executable: (file) => Promise.resolve(programs.includes(file)),
      searchPath: () => Promise.resolve("/usr/bin:/bin"),
    },
  });
}
