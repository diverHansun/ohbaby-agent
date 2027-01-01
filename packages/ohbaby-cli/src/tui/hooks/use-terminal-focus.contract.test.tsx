import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { render, Text, useInput } from "ink";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { useTerminalFocus } from "./use-terminal-focus.js";
import { useTranscriptMouse } from "./use-transcript-mouse.js";

class Output extends EventEmitter {
  readonly columns = 40;
  readonly rows = 12;
  readonly chunks: string[] = [];
  constructor(readonly isTTY: boolean) {
    super();
  }
  write(chunk: string, ...rest: unknown[]): boolean {
    this.chunks.push(chunk);
    const callback = rest.at(-1);
    if (typeof callback === "function") (callback as () => void)();
    return true;
  }
}

class Input extends PassThrough {
  readonly isTTY = true;
  setRawMode(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  ref(): this {
    return this;
  }
}

function mount(tty = true): {
  readonly input: Input;
  readonly output: Output;
  readonly keys: string[];
  readonly focused: () => boolean;
  readonly send: (text: string) => Promise<void>;
  readonly stop: () => Promise<void>;
} {
  const input = new Input();
  const output = new Output(tty);
  const keys: string[] = [];
  let focused = false;
  const Scene = (): ReactElement => {
    focused = useTerminalFocus();
    useTranscriptMouse(() => undefined);
    useInput((text) => keys.push(text));
    return <Text>content</Text>;
  };
  const app = render(<Scene />, {
    exitOnCtrlC: true,
    patchConsole: false,
    stdin: input as unknown as NodeJS.ReadStream,
    stdout: output as unknown as NodeJS.WriteStream,
  });
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 20));
  return {
    input,
    output,
    keys,
    focused: () => focused,
    send: async (text) => {
      input.write(text);
      await settle();
    },
    stop: async () => {
      app.unmount();
      await app.waitUntilExit();
      input.destroy();
    },
  };
}

const reports = (output: Output): string[] =>
  output.chunks
    .join("")
    .split("\x1b[")
    .filter((part) => part.startsWith("?1004"))
    .map((part) => part.slice(0, 6));

describe("useTerminalFocus", () => {
  it("follows focus reports without typing them", async () => {
    const app = mount();
    await app.send("");
    expect(app.focused()).toBe(true);
    await app.send("\x1b[O");
    expect(app.focused()).toBe(false);
    // The wheel also scrolls a window in the background.
    await app.send("\x1b[<64;3;3M");
    expect(app.focused()).toBe(false);
    await app.send("\x1b[I");
    expect(app.focused()).toBe(true);
    expect(app.keys).toEqual([]);
    await app.stop();
  });

  it("takes a key as focus when the terminal reported none", async () => {
    const app = mount();
    await app.send("\x1b[O");
    await app.send("x");
    expect(app.focused()).toBe(true);
    expect(app.keys).toEqual(["x"]);
    // Pasted bytes that look like a report are not one.
    await app.send("\x1b[200~\x1b[O\x1b[201~");
    expect(app.focused()).toBe(true);
    await app.stop();
  });

  it("stays unfocused when the last key arrives together with leaving", async () => {
    const app = mount();
    await app.send("\r\x1b[O");
    expect(app.focused()).toBe(false);
    await app.send("x");
    expect(app.focused()).toBe(true);
    await app.stop();
  });

  it("recognizes a report cut in two, even after Ink gave up on it", async () => {
    const app = mount();
    app.input.write("\x1b[");
    await app.send("O");
    expect(app.focused()).toBe(false);
    expect(app.keys).toEqual([]);
    await app.send("\x1b[I");
    await app.send("\x1b[");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await app.send("O");
    expect(app.focused()).toBe(false);
    await app.stop();
  });

  it("turns reports off on exit, Ctrl+C included", async () => {
    const app = mount();
    await app.send("");
    expect(reports(app.output)).toEqual(["?1004h"]);
    await app.send("\x03");
    expect(reports(app.output)).toEqual(["?1004h", "?1004l"]);
    expect(app.input.listenerCount("data")).toBe(0);
    await app.stop();
  });

  it("stays focused and silent when output is not a terminal", async () => {
    const app = mount(false);
    await app.send("\x1b[O");
    expect(app.focused()).toBe(true);
    expect(reports(app.output)).toEqual([]);
    await app.stop();
  });
});
