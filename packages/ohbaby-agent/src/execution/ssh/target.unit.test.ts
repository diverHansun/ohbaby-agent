import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listTargets, targetArgs } from "./target.js";

it("lists literal Host aliases in file order without resolving SSH configuration", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "ohbaby-ssh-target-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config");
  expect(await listTargets(config)).toEqual([]);

  await writeFile(join(root, "other"), "Host included\n");
  await writeFile(
    config,
    [
      "# Host commented",
      `Include "${join(root, "other")}"`,
      "  hOsT  lab\tpi  *.example  !excluded  # inline comment",
      "  HostName internal.example",
      "  User alice",
      "Host=pi",
      'Host = "desktop-ts" "invalid alias with spaces" dev_1',
      "Match host unmatched",
      'Host * dev? -option user@machine "prefixed"*',
    ].join("\r\n"),
  );
  expect(await listTargets(config)).toEqual([
    "lab",
    "pi",
    "desktop-ts",
    "dev_1",
  ]);
});

it("leaves default login and port to OpenSSH even with an expected identity", () => {
  expect(
    targetArgs({
      host: "Lab",
      expectedIdentity: {
        fingerprint: "SHA256:previous",
        account: "previous-user",
      },
    }),
  ).toEqual(["--", "Lab"]);
});

it("passes explicit login, port and host as separate arguments", () => {
  expect(
    targetArgs({ host: "fe80::1%en0", user: "LAB\\alice", port: 2222 }),
  ).toEqual(["-l", "LAB\\alice", "-p", "2222", "--", "fe80::1%en0"]);
  expect(targetArgs({ host: "work", user: "LAB\\Alice Smith" })).toEqual([
    "-l",
    "LAB\\Alice Smith",
    "--",
    "work",
  ]);
  expect(targetArgs({ host: "192.0.2.1", port: 65535 })).toEqual([
    "-p",
    "65535",
    "--",
    "192.0.2.1",
  ]);
  expect(targetArgs({ host: "lab.example", user: "pi" })).toEqual([
    "-l",
    "pi",
    "--",
    "lab.example",
  ]);
});

it("rejects malformed targets without echoing input in the error", () => {
  for (const host of [
    "",
    "-F",
    "pi\n",
    "lab abc",
    "user@lab",
    "host:22",
    "ssh://user:secret@lab",
    "lab;echo",
  ]) {
    expect(() => targetArgs({ host })).toThrow(
      new TypeError("Invalid SSH host"),
    );
  }
  for (const user of [
    "",
    " ",
    " user",
    "-i",
    "name\0",
    "name\n",
    "bad;user",
    "DOMAIN\\",
  ]) {
    expect(() => targetArgs({ host: "lab", user })).toThrow(
      new TypeError("Invalid SSH user"),
    );
  }
  for (const port of [0, -1, 65536, 12.5, NaN]) {
    expect(() => targetArgs({ host: "lab", port })).toThrow(
      new TypeError("Invalid SSH port"),
    );
  }
});
