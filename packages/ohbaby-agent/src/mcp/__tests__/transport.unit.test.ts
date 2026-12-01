import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTransport } from "../core/transport.js";
import { PROXY_ENVIRONMENT_KEYS } from "../../utils/network-proxy/policy.js";

describe("createTransport", () => {
  beforeEach(() => {
    // Without an installed snapshot, proxy settings come from process.env;
    // clear the developer shell's values so the expected env stays fixed.
    for (const key of PROXY_ENVIRONMENT_KEYS) {
      vi.stubEnv(key, undefined);
      vi.stubEnv(key.toLowerCase(), undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes explicit stdio env and proxy settings without inheriting secrets", async () => {
    vi.stubEnv("OHBABY_MCP_SECRET", "do-not-forward");

    const transport = createTransport({
      args: [
        "-e",
        `
const { MCP_ALLOWED, NO_PROXY, OHBABY_MCP_SECRET } = process.env;
process.stdout.write(JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: { MCP_ALLOWED, NO_PROXY, OHBABY_MCP_SECRET },
}) + "\\n");
process.stdin.resume();
`,
      ],
      command: process.execPath,
      enabled: true,
      env: { MCP_ALLOWED: "yes" },
      timeout: 5000,
      trust: false,
      type: "stdio",
    });
    if (!(transport instanceof StdioClientTransport))
      throw new Error("Expected the SDK's stdio transport");
    const message = new Promise<unknown>((resolve, reject) => {
      transport.onmessage = resolve;
      transport.onerror = reject;
      transport.onclose = (): void => {
        reject(new Error("The stdio fixture exited before reporting its env"));
      };
    });
    try {
      const [, response] = await Promise.all([transport.start(), message]);
      expect(response).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          MCP_ALLOWED: "yes",
          NO_PROXY: "localhost,127.0.0.1,::1,127.0.0.0/8",
        },
      });
    } finally {
      await transport.close();
    }
  });
});
