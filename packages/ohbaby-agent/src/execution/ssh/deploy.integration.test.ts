import { throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodeFrame } from "../remote/protocol.js";
import { copyScript } from "./bootstrap.js";
import { bundled, prepareExecutor, preflight } from "./deploy.js";
import { gatedCommand } from "./probe.js";
import {
  makeCopy,
  readInstallation,
  readRelease,
  compareVersions,
} from "./release.js";
import { SshConnections } from "./connections.js";

// Only OpenSSH is substituted. Use the actual observer, login gate, shell,
// stdin, process exit and installation files, in a private directory.
const fixture = vi.hoisted(() => ({
  home: "",
  locked: false,
  calls: [] as string[],
}));
vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  return {
    ...native,
    spawn(
      command: string,
      args: string[],
      options: object,
    ): ReturnType<typeof native.spawn> {
      if (command !== "ssh") throw new Error("unexpected child");
      if (args.includes("-G"))
        return native.spawn(
          "/bin/echo",
          ["hostname loopback\nuser alice\nport 22"],
          options,
        );
      const observer =
        args.find((arg) => arg.startsWith("KnownHostsCommand=")) ?? "";
      const [, node, file] =
        /^KnownHostsCommand="([^"]+)" "([^"]+)" %I %f %t %K %H %h %p %r$/.exec(
          observer,
        ) ?? [];
      native.execFileSync(node, [
        file,
        "HOSTNAME",
        "SHA256:" + "x".repeat(43),
        "ssh-ed25519",
        "AAAA",
        "loopback",
        "loopback",
        "22",
        "alice",
      ]);
      const script = args.at(-1) ?? "";
      fixture.calls.push(script);
      const busy = fixture.locked && script.includes("--fallback");
      if (busy) fixture.locked = false;
      return native.spawn(
        "/bin/sh",
        [
          "-c",
          busy
            ? "/bin/bash -c 'printf \"ohbaby-ssh \"; id -un; read -n 1; exit 46'"
            : script,
        ],
        {
          ...options,
          env: { ...process.env, OHBABY_HOME: fixture.home },
        },
      );
    },
  };
});
let root: string;
const platform = process.platform === "darwin" ? "darwin" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const path = "bin/" + platform + "-" + arch + "/ohbaby-exec";
const item = { path, platform, arch, sha256: "e".repeat(64) } as const;
const signal = new AbortController().signal;
const endpoint = { host: "loopback" };
const noop = (): void => {
  /* authorized test fixture */
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ohbaby-install-"));
  fixture.home = join(root, "isolated user's home");
  fixture.calls = [];
  await mkdir(join(root, path, ".."), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("fails closed on malformed records and validates version, path, platform and copy identity", () => {
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  const current = makeCopy(item, "1.0.0");
  const valid = { format: 1, current, previous: null, pendingCleanup: [] };
  expect(readInstallation(JSON.stringify(valid), item)).toEqual(valid);
  for (const extra of [
    { format: 2 },
    { current: { ...current, path: "../bin" } },
    { current: { ...current, platform: "win32" } },
    { previous: current },
    { pendingCleanup: [current.id] },
    { current: { ...current, id: "' ; exit 0" } },
  ]) {
    expect(() =>
      readInstallation(JSON.stringify({ ...valid, ...extra }), item),
    ).toThrow();
  }
  expect(() => copyScript({ ...current, id: "../" }, "managed")).toThrow();
  const win = copyScript({ ...current, platform: "win32" }, "upload");
  expect(win).toContain(current.id);
  expect(gatedCommand(true, win).length).toBeLessThan(8191);
});
it("distinguishes unavailable, low and unknown resources without hardcoding unmeasured memory thresholds", () => {
  const warnings = new Set<string>();
  const check = (header: string): ReturnType<typeof preflight> =>
    preflight(header, warnings, { minimumKiB: 20, recommendedKiB: 50 });
  expect(() => check("Linux armv7l 100")).toThrow(/Unsupported/);
  expect(() => check("Linux aarch64 10")).toThrow(/memory/);
  expect(check("Windows AMD64 20").platform).toBe("win32");
  expect(check("Darwin arm64 unknown").arch).toBe("arm64");
  expect(warnings.size).toBe(2);
});

async function manifest(
  bytes: Buffer,
  version: string,
  digest?: string,
): Promise<void> {
  const sha256 = digest ?? createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(root, path), bytes);
  await writeFile(
    join(root, "bin/manifest.json"),
    JSON.stringify({ version, targets: [{ ...item, sha256 }] }),
  );
}
function pool(): SshConnections {
  return new SshConnections({
    version: (): string => readRelease(root).version,
    prepare: (t, s, c) => prepareExecutor(t, s, c, root),
  });
}
const unix = process.platform !== "win32";
it("reports an unreadable or malformed package manifest before opening SSH", async () => {
  const failure = { stage: "deploy", code: "EXEC_MANIFEST_INVALID" };
  throws(() => bundled(root), failure);
  await writeFile(join(root, "bin/manifest.json"), "{}");
  throws(() => bundled(root), failure);
  expect(fixture.calls).toEqual([]);
});

it.runIf(unix)(
  "reports a missing executable for a listed platform",
  async () => {
    await manifest(Buffer.from("not uploaded"), "0.1.0");
    await rm(join(root, path));
    await expect(
      prepareExecutor(endpoint, signal, noop, root),
    ).rejects.toMatchObject({
      stage: "deploy",
      code: "EXEC_BINARY_MISSING",
    });
    expect(fixture.calls.some((script) => script.includes("cat >&3"))).toBe(
      false,
    );
  },
);

it.runIf(unix)(
  "rejects an altered upload before execution, refuses access before preflight",
  async () => {
    await manifest(Buffer.alloc(256 * 1024), "0.1.0", item.sha256);
    const manager = pool();
    try {
      await expect(
        manager.acquire(endpoint, signal, () => {
          throw new Error("revoked");
        }),
      ).rejects.toThrow("revoked");
      expect(fixture.calls.length).toBe(1);
      await expect(
        manager.acquire(endpoint, signal, noop),
      ).rejects.toMatchObject({ stage: "deploy", code: "DAMAGED" });
      expect(fixture.calls.some((call) => call.includes("--managed"))).toBe(
        false,
      );
      await expect(
        readFile(join(fixture.home, "execute/install.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await manager.close();
    }
  },
  15000,
);

it.runIf(unix)("leaves unknown installations untouched", async () => {
  await manifest(Buffer.from("never sent"), "0.1.0");
  const dir = join(fixture.home, "execute");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "install.json");
  await writeFile(file, '{"format":2}');
  await expect(
    prepareExecutor(endpoint, signal, noop, root),
  ).rejects.toMatchObject({ code: "INVALID_RECORD" });
  expect(await readFile(file, "utf8")).toBe('{"format":2}');
});

const release = process.env.OHBABY_EXEC_PACKAGE_ROOT;
it.runIf(unix && !!release)(
  "installs a real candidate, reuses a verified winner and repairs it without overwriting",
  async () => {
    const pkg = readRelease(release);
    const native = pkg.targets.find((t) => t.path === path);
    if (!native) throw new Error("missing native binary");
    await manifest(
      await readFile(join(pkg.root, path)),
      pkg.version,
      native.sha256,
    );
    const manager = pool(),
      other = pool(),
      repair = pool();
    const record = async (): Promise<ReturnType<typeof readInstallation>> =>
      readInstallation(
        await readFile(join(fixture.home, "execute/install.json"), "utf8"),
        item,
      );
    try {
      const [a, b] = await Promise.all([
        manager.acquire(endpoint, signal, noop),
        other.acquire(endpoint, signal, noop),
      ]);
      expect(a.client.info.executorVersion).toBe(pkg.version);
      expect(b.client.info.executorVersion).toBe(pkg.version);
      const first = await record();
      expect(first.previous).toBeNull();
      if (!first.current) throw new Error("missing published entry");
      a.release();
      b.release();
      await Promise.all([manager.close(), other.close()]);
      await writeFile(
        join(fixture.home, "execute", first.current.path),
        "bad copy",
      );
      const next = await repair.acquire(endpoint, signal, noop);
      expect((await record()).current?.id).not.toBe(first.current.id);
      expect(next.client.info.executorVersion).toBe(pkg.version);
      next.release();
      await repair.close();

      // A missing local upgrade must still allow the verified installed copy.
      const installed = await record();
      const uploads = (): number =>
        fixture.calls.filter((call) => call.includes("cat >&3")).length;
      const before = uploads();
      expect(before).toBeGreaterThan(0);
      await writeFile(
        join(root, "bin/manifest.json"),
        JSON.stringify({ version: "999.0.0", targets: [native] }),
      );
      await rm(join(root, path));
      const fallback = await prepareExecutor(endpoint, signal, noop, root);
      try {
        expect(fallback.client.info.executorVersion).toBe(pkg.version);
        expect(uploads()).toBe(before);
        expect(fallback.client.info.capabilities).toContain("fs.stat");
        await expect(
          fallback.client.request("fs.stat", {
            root,
            path: join(root, "bin/manifest.json"),
            noFollow: false,
          }),
        ).resolves.toMatchObject({ kind: "file" });
        expect(fallback.warnings).toContain(
          "Upgrade failed. Using verified executor " + pkg.version + ".",
        );
        expect(await record()).toEqual(installed);
      } finally {
        await fallback.client.close();
        await fallback.closed;
      }
    } finally {
      await Promise.all([manager.close(), other.close(), repair.close()]);
    }
  },
  60000,
);

it.runIf(unix && !!release)(
  "retries a busy fallback with the same bytes and never downgrades a newer record",
  async () => {
    const pkg = readRelease(release);
    const native = pkg.targets.find((t) => t.path === path);
    if (!native) throw new Error("No native executable");
    await manifest(
      await readFile(join(pkg.root, path)),
      pkg.version,
      native.sha256,
    );
    const dir = join(fixture.home, "execute");
    const newer = makeCopy(native, "999.0.0");
    const record = {
      format: 1,
      current: newer,
      previous: null,
      pendingCleanup: [],
    };
    await mkdir(dir, { recursive: true });
    const file = join(dir, "install.json");
    await writeFile(file, JSON.stringify(record));
    fixture.locked = true;
    const manager = pool();
    try {
      const lease = await manager.acquire(endpoint, signal, noop);
      const after = readInstallation(await readFile(file, "utf8"), native);
      expect(after.current).toEqual(newer);
      expect(after.pendingCleanup).toHaveLength(1);
      expect(
        fixture.calls.filter((call) => call.includes("--fallback")),
      ).toHaveLength(2);
      expect(
        fixture.calls.filter((call) => call.includes("cat >&3")),
      ).toHaveLength(1);
      lease.release();
    } finally {
      await manager.close();
    }
  },
  30_000,
);

it.runIf(unix)(
  "does not treat an installed backup as a bundled digest when a newer protocol rejects hello",
  async () => {
    const dir = join(fixture.home, "execute");
    const reply = encodeFrame({
      id: 1,
      type: "error",
      code: "PROTOCOL_MISMATCH",
      protocol: 2,
      message: "v2",
    });
    const program = Buffer.from(
      "#!/usr/bin/env node\nprocess.stdin.once('data',()=>{process.stdout.write(Buffer.from('" +
        reply.toString("base64") +
        "','base64'));process.stdin.resume()})",
    );
    const sha256 = createHash("sha256").update(program).digest("hex");
    const current = makeCopy({ ...item, sha256 }, "1.0.0");
    const previous = makeCopy({ ...item, sha256 }, "0.1.0");
    await mkdir(join(dir, "locks"), { recursive: true });
    for (const entry of [current, previous]) {
      await mkdir(join(dir, "copies", entry.id), { recursive: true });
      await writeFile(join(dir, entry.path), program, { mode: 0o700 });
      await writeFile(join(dir, "locks", entry.id + ".lock"), "");
    }
    const file = join(dir, "install.json");
    const text = JSON.stringify({
      format: 1,
      current,
      previous,
      pendingCleanup: [],
    });
    await writeFile(file, text);
    await writeFile(
      join(root, "bin/manifest.json"),
      JSON.stringify({
        version: "0.1.0",
        targets: [
          {
            ...item,
            platform: "win32",
            arch: "x64",
            path: "bin/win32-x64/ohbaby-exec.exe",
          },
        ],
      }),
    );
    await expect(
      prepareExecutor(endpoint, signal, noop, root),
    ).rejects.toMatchObject({ stage: "deploy", code: "EXEC_TARGET_MISSING" });
    expect(
      fixture.calls.filter((script) => script.includes("--managed")),
    ).toHaveLength(1);
    expect(await readFile(file, "utf8")).toBe(text);
  },
);
