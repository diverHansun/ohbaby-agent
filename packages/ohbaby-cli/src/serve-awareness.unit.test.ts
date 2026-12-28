import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// eslint-disable-next-line no-restricted-imports -- Exercise the resolver injected by the CLI composition root.
import { resolveOhbabyHome } from "ohbaby-agent";
import { readServeCoexistenceNotice } from "./serve-awareness.js";

describe("readServeCoexistenceNotice", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup
        .splice(0)
        .map((path) => rm(path, { force: true, recursive: true })),
    );
  });

  it.each([
    { useEnvironment: false, desktop: undefined },
    { useEnvironment: true, desktop: undefined },
    { useEnvironment: true, desktop: true },
  ])(
    "notices a live matching server (environment=$useEnvironment, desktop=$desktop)",
    async ({ useEnvironment, desktop }) => {
      const homeDirectory = await mkdtemp(join(tmpdir(), "ohbaby-awareness-"));
      cleanup.push(homeDirectory);
      const serverDirectory = useEnvironment
        ? join(homeDirectory, "server")
        : join(homeDirectory, ".ohbaby", "server");
      await mkdir(serverDirectory, { recursive: true });
      await writeFile(
        join(serverDirectory, "daemon.pid"),
        JSON.stringify({
          pid: process.pid,
          startedAt: 1,
          startToken: "linux:boot:1",
          token: "pid-token",
        }),
        "utf8",
      );
      await writeFile(
        join(serverDirectory, "daemon-state.json"),
        JSON.stringify({
          authToken: "auth-token",
          desktop,
          host: "127.0.0.1",
          packageVersion: "0.1.7",
          pid: process.pid,
          pidToken: "pid-token",
          startToken: "linux:boot:1",
          port: 4567,
          status: "running",
          updatedAt: 2,
        }),
        "utf8",
      );
      const fetchImpl = vi.fn<typeof fetch>(() =>
        Promise.resolve(Response.json({ ok: true, packageVersion: "0.1.7" })),
      );

      // A PID that cannot be tied to the service must not receive the token.
      const options: Parameters<typeof readServeCoexistenceNotice>[0] = {
        fetch: fetchImpl,
        ...(useEnvironment
          ? { environment: { OHBABY_HOME: homeDirectory } }
          : {
              homeDirectory,
              environment: { OHBABY_HOME: join(homeDirectory, "ignored") },
            }),
        packageVersion: "0.1.7",
      };
      for (const match of ["gone", "unverified"] as const) {
        await expect(
          readServeCoexistenceNotice(options, resolveOhbabyHome, () =>
            Promise.resolve(match),
          ),
        ).resolves.toBeUndefined();
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      const matchProcess = vi.fn(() => Promise.resolve("same" as const));
      const notice = await readServeCoexistenceNotice(
        options,
        resolveOhbabyHome,
        matchProcess,
      );
      expect(matchProcess).toHaveBeenCalledWith(
        expect.objectContaining({
          pid: process.pid,
          startToken: "linux:boot:1",
        }),
        expect.anything(),
      );
      if (desktop) {
        expect(notice).toContain("ohbaby desktop app");
        expect(notice).toContain("use both at once");
        expect(notice).not.toMatch(/http:|serve stop|auth-token/);
      } else {
        expect(notice).toContain("http://127.0.0.1:4567");
      }
      expect(fetchImpl).toHaveBeenCalledWith(
        "http://127.0.0.1:4567/api/health",
        expect.objectContaining({
          headers: { authorization: "Bearer auth-token" },
        }),
      );
    },
  );

  it("fails closed when state version does not match the CLI", async () => {
    const homeDirectory = await mkdtemp(join(tmpdir(), "ohbaby-awareness-"));
    cleanup.push(homeDirectory);
    const serverDirectory = join(homeDirectory, ".ohbaby", "server");
    await mkdir(serverDirectory, { recursive: true });
    await writeFile(
      join(serverDirectory, "daemon.pid"),
      JSON.stringify({ pid: process.pid, startedAt: 1, token: "pid-token" }),
      "utf8",
    );
    await writeFile(
      join(serverDirectory, "daemon-state.json"),
      JSON.stringify({
        host: "127.0.0.1",
        packageVersion: "0.1.6",
        pid: process.pid,
        pidToken: "pid-token",
        port: 4567,
        status: "running",
        updatedAt: 2,
      }),
      "utf8",
    );

    await expect(
      readServeCoexistenceNotice(
        {
          fetch: vi.fn(),
          homeDirectory,
          packageVersion: "0.1.7",
        },
        resolveOhbabyHome,
        () => Promise.resolve("same"),
      ),
    ).resolves.toBeUndefined();
  });
});
