import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

function load(nodeEnv?: string): { build: string; nodeEnv: string | null } {
  const { NODE_ENV: _nodeEnv, ...env } = process.env;
  // Plain Node, like the published CLI: tsx caches imports apart from require.
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `await import("./src/react-production.ts");
       await import("react/jsx-runtime");
       await import("ink");
       const { createRequire } = await import("node:module");
       // Reading a module's export names lists files that never run.
       const builds = Object.values(createRequire(process.cwd() + "/x.js").cache)
         .filter((module) => module.loaded)
         .map((module) => /react[^/\\\\]*\\.(development|production)\\.js$/u.exec(module.id)?.[1])
         .filter(Boolean);
       console.log(JSON.stringify({
         build: [...new Set(builds)].join(),
         nodeEnv: process.env.NODE_ENV ?? null,
       }));`,
    ],
    {
      cwd: packageRoot,
      encoding: "utf8",
      env: nodeEnv === undefined ? env : { ...env, NODE_ENV: nodeEnv },
    },
  );
  return JSON.parse(output) as { build: string; nodeEnv: string | null };
}

describe("React build of the terminal UI", () => {
  it("is the production one, without passing NODE_ENV on to commands", () => {
    expect(load()).toEqual({ build: "production", nodeEnv: null });
  });

  it("leaves a NODE_ENV the user set alone", () => {
    expect(load("development")).toEqual({
      build: "development",
      nodeEnv: "development",
    });
  });
});
