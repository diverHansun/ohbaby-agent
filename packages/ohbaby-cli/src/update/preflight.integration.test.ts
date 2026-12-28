import { fork } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
  reviewUpgrade,
  runUninstallPreflight,
  runUpgradePreflight,
} from "./preflight.js";

const { resolveOhbabyHome } =
  await vi.importActual<typeof import("ohbaby-agent")>("ohbaby-agent");
const {
  inspectDaemonForMaintenance,
  inspectDaemonForUpgrade,
  stopDaemonFromState,
} = await vi.importActual<typeof import("ohbaby-server")>("ohbaby-server");

it.each([false, true])(
  "protects running services and waits for confirmed exit (shared %s)",
  async (shared) => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-idle-shutdown-"));
    const home = join(root, "ohbaby");
    const workdir = join(root, "workspace");
    const fixture = join(root, "daemon.mjs");
    const daemonModule = pathToFileURL(
      resolve("packages/ohbaby-server/src/runtime/daemon/main.ts"),
    ).href;
    const env = {
      ...process.env,
      OHBABY_HOME: home,
      OHBABY_DB_PATH: join(root, "sessions.db"),
      OHBABY_STORAGE_ROOT: join(root, "storage"),
      XDG_DATA_HOME: join(root, "data"),
      APPDATA: join(root, "data"),
      LOCALAPPDATA: join(root, "data"),
    };
    await mkdir(workdir);
    await writeFile(
      fixture,
      `import { startDaemonServer } from ${JSON.stringify(daemonModule)};
await startDaemonServer({
  sharedHost: ${String(shared)},
  authToken: "temporary-token", defaultPort: 0,
  dbPath: ${JSON.stringify(join(root, "sessions.db"))},
  workdir: ${JSON.stringify(workdir)}
});
process.send("ready");`,
    );

    const child = fork(fixture, {
      env,
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(child, "exit");
    try {
      await Promise.race([
        once(child, "message"),
        exited.then(([code]) => {
          throw new Error(`Daemon exited before readiness: ${String(code)}`);
        }),
      ]);
      const options = {
        installMethod: {
          kind: "script" as const,
          installDir: join(home, "install"),
        },
        env,
      };
      const state = JSON.parse(
        await readFile(join(home, "server", "daemon-state.json"), "utf8"),
      ) as {
        pid: number;
        pidToken: string;
        port: number;
        packageVersion: string;
      };
      const runtime = {
        resolveOhbabyHome,
        inspectDaemonForMaintenance,
        inspectDaemonForUpgrade,
        stopDaemonFromState,
      };
      if (shared) {
        async function request(
          action: string,
          role: string,
        ): Promise<Response> {
          const response = await fetch(
            `http://127.0.0.1:${String(state.port)}/api/service/${action}`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer temporary-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                pidToken: state.pidToken,
                protocol: 1,
                packageVersion: state.packageVersion,
                role,
                key: (role === "desktop" ? "a" : "b").repeat(64),
              }),
            },
          );
          expect(response.status).toBe(200);
          return response;
        }
        const foreground = await request("attach", "foreground");
        const desktop = await request("attach", "desktop");
        const stop = vi.fn(stopDaemonFromState);
        const using = { ...runtime, stopDaemonFromState: stop };
        const inUse = {
          ok: false,
          reasons: [expect.stringContaining("desktop app is running")],
        };
        expect(await reviewUpgrade(options, using)).toMatchObject(inUse);
        expect(await runUninstallPreflight(options, using)).toMatchObject(
          inUse,
        );
        expect(stop).not.toHaveBeenCalled();
        expect(child.exitCode).toBeNull();
        await request("release", "desktop");
        await desktop.body?.cancel();
        expect(foreground.body).toBeTruthy();
        const review = await reviewUpgrade(options, runtime);
        if (!review.ok) throw new Error(review.reasons.join("\n"));
        expect(review).toMatchObject({
          needsYes: true,
          warnings: [expect.stringContaining("foreground ohbaby serve")],
        });
        expect(
          await runUpgradePreflight(
            { ...options, approved: review.daemon },
            runtime,
          ),
        ).toEqual({ ok: true, stoppedDaemon: true });
      } else {
        // An update leaves such a service to the user. Uninstalling may stop it.
        expect(await reviewUpgrade(options, runtime)).toMatchObject({
          ok: false,
          reasons: expect.arrayContaining([
            expect.stringContaining("older ohbaby service"),
          ]) as string[],
        });
        expect(child.exitCode).toBeNull();
        expect(await runUninstallPreflight(options, runtime)).toEqual({
          ok: true,
          stoppedDaemon: true,
        });
      }
      expect(await exited).toEqual([0, null]);
      expect(
        JSON.parse(
          await readFile(join(home, "server", "daemon-shutdown.json"), "utf8"),
        ),
      ).toMatchObject({
        pid: state.pid,
        pidToken: state.pidToken,
        cleanup: { status: "confirmed" },
      });
      const after = await reviewUpgrade(options, runtime);
      if (!after.ok) throw new Error(after.reasons.join("\n"));
      expect(after).toMatchObject({ needsYes: false, warnings: [] });
      expect(
        await runUpgradePreflight(
          { ...options, approved: after.daemon },
          runtime,
        ),
      ).toEqual({ ok: true, stoppedDaemon: false });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
