import { describe, expect, it } from "vitest";
import { FetchDaemonEventStream } from "./events.js";

describe("daemon event backlog", () => {
  it("lets other work run between slices of a long backlog, in order", async () => {
    const frames = Array.from(
      { length: 60 },
      (_, index) =>
        `id: ${String(index)}\ndata: {"type":"error","message":"${String(index)}"}\n\n`,
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(
          new TextEncoder().encode(
            `data: {"type":"hello"}\n\n${frames.join("")}`,
          ),
        );
      },
    });
    const stream = new FetchDaemonEventStream({
      baseUrl: "http://fixture",
      clientId: "client",
      token: "token",
      fetch: (): Promise<Response> => Promise.resolve(new Response(body)),
    });
    const seen: number[] = [];
    let seenWhenPainted: number | undefined;
    await new Promise<void>((resolve) => {
      void stream.start({
        onEvent: ({ id }) => {
          if (id === undefined) return;
          // Stands for the browser's next paint: it waits for a free moment.
          if (seen.length === 0)
            setTimeout(() => {
              seenWhenPainted = seen.length;
            }, 0);
          seen.push(id);
          const until = performance.now() + 5;
          while (performance.now() < until);
          if (seen.length === frames.length) resolve();
        },
      });
    });
    await stream.close();
    expect(seen).toEqual(frames.map((_, index) => index));
    expect(seenWhenPainted).toBeLessThan(frames.length / 2);
  });
});
