// Synthetic SDK v2 stdio server used by the live daemon acceptance runner.
import { createRequire } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const require = createRequire(
  new URL("../../packages/ohbaby-agent/package.json", import.meta.url),
);
const { McpServer } = require("@modelcontextprotocol/server");
const { serveStdio } = require("@modelcontextprotocol/server/stdio");
const [dir, events] = process.argv.slice(2);
const bytes = (name) => readFileSync(join(dir, name)).toString("base64");
const log = (name) => appendFileSync(events, name + "\n");
serveStdio(() => {
  const server = new McpServer({ name: "media", version: "1.0.0" });
  for (const kind of ["image", "audio", "video", "links"]) {
    server.registerTool(
      kind,
      {
        description: "Return the requested " + kind + " sample.",
        annotations: { readOnlyHint: true },
      },
      () => {
        log("call:" + kind);
        if (kind === "links")
          return {
            content: ["chosen", "other"].map((name) => ({
              type: "resource_link",
              uri: "frame://" + name,
              name,
              mimeType: "image/png",
            })),
          };
        if (kind === "video")
          return {
            content: [
              {
                type: "resource",
                resource: {
                  uri: "video://sample",
                  mimeType: "video/mp4",
                  blob: bytes("fixture.mp4"),
                },
              },
            ],
          };
        const image = kind === "image";
        return {
          content: [
            {
              type: kind,
              mimeType: image ? "image/png" : "audio/wav",
              data: bytes(image ? "card0.png" : "fixture.wav"),
            },
          ],
        };
      },
    );
  }
  for (const name of ["chosen", "other"]) {
    const uri = "frame://" + name;
    server.registerResource(name, uri, { mimeType: "image/png" }, () => {
      log("read:" + name);
      return {
        contents: [
          {
            uri,
            mimeType: "image/png",
            blob: bytes(name === "chosen" ? "card0.png" : "card1.png"),
          },
        ],
      };
    });
  }
  return server;
});
