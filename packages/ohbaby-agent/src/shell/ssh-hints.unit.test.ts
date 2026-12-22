import { expect, it } from "vitest";
import { simpleSshTarget, sshResultHint } from "./ssh-hints.js";

it("recognizes only literal ssh targets with simple remote commands", () => {
  expect(simpleSshTarget("ssh router")).toBe("router");
  expect(simpleSshTarget("ssh dev@pi.lab 'uname -m'")).toBe("dev@pi.lab");
  for (const command of [
    "echo ssh pi",
    "ssh -J jump pi",
    "ssh -p 22 pi",
    "ssh -i key pi",
    "ssh -o BatchMode=yes pi",
    "ssh pi -L 8080:localhost:80",
    "ssh $host uptime",
    "ssh pi echo $HOME",
    "ssh pi $(date)",
    "ssh pi uptime | cat",
    "ssh pi 'uptime' && ls",
    "ssh pi uptime\nls",
    "ssh pi > log",
    "ssh pi 'echo hi; whoami'",
    "SSH_AUTH_SOCK=x ssh pi uptime",
    "ssh pi\u001b[0m",
  ])
    expect(simpleSshTarget(command), command).toBeUndefined();
});

it("offers advice for ssh diagnostics without attributing every failure to SSH", () => {
  const command = "ssh pi uptime";
  const refused = "ssh: connect to host pi port 22: Connection refused";
  const result = { status: "failed", exitCode: 255 };
  expect(sshResultHint(command, result, refused)).toContain(
    "If this message came from the local SSH client, check the SSH destination and network connection",
  );
  expect(sshResultHint(command, result, "remote error")).toBe(
    "SSH exited with code 255. Verify the remote state before retrying.",
  );
  expect(
    sshResultHint(command, { status: "failed", exitCode: 1 }, refused),
  ).toBe("");
  expect(
    sshResultHint(command, { status: "completed", exitCode: 0 }, refused),
  ).toBe("");
  expect(sshResultHint("ssh pi uptime | head", result, refused)).toBe("");
});

it("reports interrupted SSH clients without mistaking a launch failure for a signal", () => {
  const command = "ssh pi uptime";
  for (const result of [
    { status: "cancelled" },
    { status: "timed_out" },
    { status: "lost" },
    { status: "failed", signal: "SIGTERM", exitCode: null },
  ]) {
    expect(sshResultHint(command, result, "")).toContain(
      "remote command may still be running",
    );
  }
  expect(
    sshResultHint(
      command,
      { status: "failed", exitCode: null, signal: null },
      "spawn error",
    ),
  ).toBe("");
});
