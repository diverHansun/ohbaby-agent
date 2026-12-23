import { createServer } from "node:http";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import type { DaemonState } from "ohbaby-server";
import { expect, it, vi } from "vitest";
import { startServeForeground } from "./foreground.js";

const state: DaemonState = {
  shared: true,
  status: "running",
  updatedAt: 1,
  pid: process.pid,
  pidToken: "test-host",
  host: "127.0.0.1",
  port: 9876,
  packageVersion: "0.1.27",
  authToken: "test-api",
};

it.each([
  { packageVersion: "0.1.25" },
  { packageVersion: undefined },
  { packageVersion: "newest" },
  { shared: false },
  { pidToken: undefined },
])(
  "refuses an incompatible or unverifiable existing host (%o) before attaching",
  async (changes) => {
    const inspect = vi.fn(() => Promise.resolve({ ...state, ...changes }));
    await expect(startServeForeground({}, "0.1.26", inspect)).rejects.toThrow(
      /Cannot open Web/,
    );
    expect(inspect).toHaveBeenCalledOnce();
  },
);

it("lets an older CLI hold only the foreground connection and use the newer daemon's Web assets", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? "");
    if (req.url === "/api/service/attach") {
      if (req.headers.authorization !== "Bearer test-api") {
        res.writeHead(401).end();
        return;
      }
      res.write(
        JSON.stringify({ ok: true, protocol: 1, packageVersion: "0.1.27" }) +
          "\n",
      );
    } else if (req.url === "/") res.end("0.1.27 Web");
    else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing port");
    const active = await startServeForeground(
      { webAssetsDir: "unavailable-old-assets" },
      "0.1.26",
      () => Promise.resolve({ ...state, port: address.port }),
    );
    try {
      expect(active.foreground).toBe("acquired");
      expect(
        new URLSearchParams(new URL(active.url).hash.slice(1)).get("directory"),
      ).toBe(await realpath(process.cwd()));
      expect(await (await fetch(active.url)).text()).toBe("0.1.27 Web");
      expect(paths).toEqual(["/api/service/attach", "/"]);
    } finally {
      await active.stop();
      await active.waitUntilClosed?.();
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it.each([
  ["0.0.0.0", "127.0.0.1"],
  ["::", "[::1]"],
  ["[::]", "[::1]"],
])("uses loopback for the %s bind address", async (host, local) => {
  const requests: string[] = [];
  const network = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    requests.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          protocol: 1,
          packageVersion: state.packageVersion,
        }) + "\n",
      ),
    );
  });
  try {
    const active = await startServeForeground({}, "0.1.27", () =>
      Promise.resolve({ ...state, host }),
    );
    try {
      const origin = `http://${local}:9876`;
      expect(new URL(active.url).origin).toBe(origin);
      expect(requests).toEqual([
        origin + "/api/service/attach",
        origin + "/v1/scopes/open",
      ]);
    } finally {
      await active.stop();
      await active.waitUntilClosed?.();
    }
  } finally {
    network.mockRestore();
  }
});
