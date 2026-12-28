import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

interface Loaded {
  readonly build: string;
  readonly nodeEnv: string | null;
}

function load(
  user: Readonly<Record<string, string>>,
  project: Readonly<Record<string, string>> = {},
): Loaded {
  const { NODE_ENV: _nodeEnv, ...env } = process.env;
  // Plain Node, like the published CLI: tsx caches imports apart from require.
  const output = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const initialNodeEnv = process.env.NODE_ENV;
       Object.assign(process.env, JSON.parse(process.argv[1]));
       const { preloadReact } = await import("./src/react-production.ts");
       await preloadReact(initialNodeEnv);
       await import("react");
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
      JSON.stringify(project),
    ],
    { cwd: packageRoot, encoding: "utf8", env: { ...env, ...user } },
  );
  return JSON.parse(output) as Loaded;
}

afterEach(() => {
  vi.doUnmock("ink");
  vi.unstubAllEnvs();
});

describe("React build of the terminal UI", () => {
  it("is the production one, without passing NODE_ENV on to commands", () => {
    expect(load({})).toMatchObject({ build: "production", nodeEnv: null });
  });

  it("leaves a NODE_ENV the user set alone", () => {
    expect(load({ NODE_ENV: "development" })).toMatchObject({
      build: "development",
      nodeEnv: "development",
    });
  });

  it("selects React before project overrides and passes the project value to commands", () => {
    expect(load({}, { NODE_ENV: "development" })).toEqual({
      build: "production",
      nodeEnv: "development",
    });
  });

  it("restores the environment when loading fails", async () => {
    vi.stubEnv("NODE_ENV", "from-project");
    vi.stubEnv("OHBABY_TEST_PROJECT", "loaded");
    const seen: (string | undefined)[] = [];
    vi.doMock("ink", () => {
      seen.push(process.env.NODE_ENV, process.env.OHBABY_TEST_PROJECT);
      process.env.OHBABY_TEST_PROJECT = "updated";
      throw new Error("broken");
    });
    const { preloadReact } = await import("./react-production.js");
    await expect(preloadReact(undefined)).rejects.toThrow();
    expect(seen).toEqual(["production", "loaded"]);
    expect(process.env.NODE_ENV).toBe("from-project");
    expect(process.env.OHBABY_TEST_PROJECT).toBe("updated");
  });
});
