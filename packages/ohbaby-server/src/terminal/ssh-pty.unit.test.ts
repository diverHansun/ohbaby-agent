import { EventEmitter } from "node:events";
import { Ssh } from "ohbaby-agent";
import { expect, it, vi } from "vitest";
import type { TerminalPty } from "./pty.js";
import { awaitTerminalReady, terminalCommand } from "./ssh-pty.js";

function handshake(windows = false): {
  task: Promise<void>;
  events: EventEmitter;
  writes: string[];
  controller: AbortController;
  ready: ReturnType<typeof vi.fn>;
} {
  const events = new EventEmitter();
  const writes: string[] = [];
  const controller = new AbortController();
  const pty: Pick<TerminalPty, "write" | "onExit" | "onData"> = {
    onData(listener: (chunk: string) => void) {
      events.on("data", listener);
      return {
        dispose: (): void => {
          events.off("data", listener);
        },
      };
    },
    onExit(listener) {
      events.on("exit", listener);
      return {
        dispose: (): void => {
          events.off("exit", listener);
        },
      };
    },
    write(bytes: string) {
      writes.push(bytes);
    },
  };
  const ready = vi.fn();
  const login: Ssh.TerminalLogin = {
    args: [],
    env: {},
    verify(account) {
      if (account !== "lab\\user")
        throw new Ssh.SshLoginError("identity", "MISMATCH");
    },
    failure() {
      return new Ssh.SshLoginError("login", "FAILED");
    },
  };
  const task = awaitTerminalReady(
    pty,
    login,
    "abcd",
    controller.signal,
    ready,
    windows,
  );
  return { task, events, writes, controller, ready };
}

it("consumes a split identity and READY once, preserving the very first prompt", async () => {
  const { task, events, writes, ready } = handshake();
  events.emit("data", "private banner\r\nabcdUS");
  expect(writes).toEqual([]);
  events.emit("data", "ER:lab\\user\r\n");
  expect(writes).toEqual(["1"]);
  events.emit("data", "abcdREAD");
  expect(ready).not.toHaveBeenCalled();
  events.emit("data", "Y\r\n\x1b[32mPS> ");
  await task;
  expect(ready).toHaveBeenCalledWith("\x1b[32mPS> ");
  expect(events.listenerCount("data")).toBe(0);
  expect(events.listenerCount("exit")).toBe(0);
});
it("acknowledges split Windows title events before handing over input and the first prompt", async () => {
  const { task, events, writes, ready } = handshake(true);
  events.emit("data", "\x1b]0;Windows PowerShell\x07abcdUSER:wrong\r\n");
  events.emit("data", "\x1b]0;abcdUSER:lab\\user");
  expect(writes).toEqual([]);
  events.emit("data", "\x07");
  expect(writes).toEqual(["1"]);
  events.emit("data", "\x1b]2;abcdREADY\x1b");
  expect(ready).not.toHaveBeenCalled();
  ready.mockImplementation(() => writes.push("first command"));
  events.emit("data", "\\\x1b]0;Windows PowerShell\x07PS> ");
  await task;
  expect(writes).toEqual(["1", "2", "first command"]);
  expect(ready).toHaveBeenCalledWith("\x1b]0;Windows PowerShell\x07PS> ");
  expect(events.listenerCount("data")).toBe(0);
});
it("fails Windows folder errors without handing input to an unrelated shell", async () => {
  const { task, events, writes, ready } = handshake(true);
  events.emit("data", "\x1b]0;abcdUSER:lab\\user\x07");
  events.emit("data", "\x1b]0;abcdCWD\x07");
  await expect(task).rejects.toMatchObject({ code: "SSH_TERMINAL_DIRECTORY" });
  expect(writes).toEqual(["1"]);
  expect(ready).not.toHaveBeenCalled();
});
it("never writes a grant for a different account", async () => {
  const { task, events, writes, ready } = handshake();
  events.emit("data", "abcdUSER:wrong\r\n");
  await expect(task).rejects.toMatchObject({ code: "MISMATCH" });
  expect(writes).toEqual([]);
  expect(ready).not.toHaveBeenCalled();
});
it("refuses an invalid directory and a zero exit without a ready marker", async () => {
  for (const cwd of [true, false]) {
    const { task, events, ready } = handshake();
    events.emit("data", "abcdUSER:lab\\user\r\n");
    if (cwd) events.emit("data", "abcdCWD\r\n");
    events.emit("exit", { exitCode: 0 });
    await expect(task).rejects.toMatchObject({
      code: cwd ? "SSH_TERMINAL_DIRECTORY" : "FAILED",
    });
    expect(ready).not.toHaveBeenCalled();
  }
});
it("detaches an interrupted handshake without ever accepting input", async () => {
  const { task, events, controller, ready, writes } = handshake();
  controller.abort();
  events.emit("data", "abcdUSER:lab\\user\r\n");
  await expect(task).rejects.toMatchObject({ code: "CANCELLED" });
  expect(ready).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});
it("quotes remote paths independently of the local shell", () => {
  const path = "中文 'path' & $(echo hidden)";
  expect(terminalCommand(false, path, "tag")).toContain(
    "ohbaby '中文 '\\''path'\\'' & $(echo hidden)'",
  );
  const cmd = terminalCommand(true, path, "tag");
  expect(cmd).not.toContain(path);
  const script = Buffer.from(cmd.split(" ").at(-1) ?? "", "base64").toString(
    "utf16le",
  );
  expect(script).toContain("Set-Location -LiteralPath");
  expect(script).toContain("[Console]::Title='tagUSER:");
  expect(script).toContain("[Console]::Title='tagREADY'");
  expect(script).toContain("[Console]::Title=$title");
  expect(script).not.toContain("[Console]::Write");
  expect(script).toContain(Buffer.from(path).toString("base64"));
  expect(script).not.toContain("echo hidden");
});
