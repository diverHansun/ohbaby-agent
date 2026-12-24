import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  testLogin,
  supportsSshPassword,
  SshLoginError,
  type SshLoginOptions,
} from "./index.js";
import { identify } from "./openssh.js";
import {
  credentialId,
  saveCredential,
  forgetCredential,
  loadCredential,
} from "./credentials.js";

const vault = vi.hoisted(() => new Map<string, string>());
vi.mock("@napi-rs/keyring", () => ({
  AsyncEntry: class {
    constructor(
      readonly service: string,
      readonly id: string,
    ) {
      expect(service).toBe("ohbaby.ssh");
    }
    getPassword(): string | null {
      return vault.get(this.id) ?? null;
    }
    setPassword(value: string): void {
      if (fixture.mode === "locked") throw new Error("locked");
      vault.set(this.id, value);
    }
    deleteCredential(): boolean {
      return vault.delete(this.id);
    }
  },
}));
// Isolate the network and credential store. The real observer and askpass helper run as child processes.
const fixture = vi.hoisted(() => ({
  mode: "trusted",
  password: "fixture-pass",
  helpers: [] as string[],
  script: String.raw`
const {spawnSync} = require("node:child_process")
const {createHash} = require("node:crypto")
if (process.env.FIXTURE_NODE_OPTIONS) process.env.NODE_OPTIONS = process.env.FIXTURE_NODE_OPTIONS
const args = process.argv.slice(1)
const mode = process.env.FIXTURE_MODE
const host = args[args.indexOf("--") + 1]
const user = args.includes("-l") ? args[args.indexOf("-l") + 1] : "alice"
if (args.includes("-G")) {
  console.log("hostname " + host + "\nuser " + user + "\nport 22")
  if (mode === "proxy") console.log("proxyjump jump")
  if (mode === "ip-write") console.log("checkhostip yes")
  process.exit(0)
}
const option = args.find(arg=>arg.startsWith("KnownHostsCommand="))
const [,node,file] = /^KnownHostsCommand="([^"]+)" "([^"]+)"/.exec(option)
const key = mode === "changed" ? "AQID" : "AAEC"
const hash = createHash("sha256").update(Buffer.from(key,"base64")).digest("base64").slice(0,-1)
const obs = spawnSync(node,[file,"HOSTNAME","SHA256:"+hash,"ssh-ed25519",key,host,host,"22",user])
if (obs.status || obs.stdout.length) process.exit(89)
if (mode === "new" && !args.some(arg=>arg.includes("UserKnownHostsFile="))) {
  console.error("No ED25519 host key is known for " + host + " and you have requested strict checking.")
  console.error("Host key verification failed.")
  process.exit(255)
}
function deny() {
  console.error(user + "@" + host + ": Permission denied (publickey,password).")
  process.exit(255)
}
if (mode === "disabled") {
  console.error(user + "@" + host + ": Permission denied (publickey).")
  process.exit(255)
}
if (!args.includes("PreferredAuthentications=password")) deny()
if (mode !== "silent") {
  const prompt = mode === "other" ? "Enter passphrase for key: " : user+"@"+host+"'s password: "
  const response = spawnSync(process.env.SSH_ASKPASS,[prompt],{encoding:"utf8"})
  if (response.stdout && ["other","changed"].includes(mode)) {
    require("node:fs").writeFileSync(process.env.OHBABY_HOME+"/leak","unexpected response")
  }
  const received = createHash("sha256").update(response.stdout ?? "").digest("hex")
  if (mode==="revoked" || received !== "e6d77c3e1670c9cd038c674e92fb3f53e905d76fd4852b6b5660379d1f4721df") deny()
}
console.log("ohbaby-ssh " + user)
process.stdin.once("data",()=>{console.log("ok");process.exit(0)})
`,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const native = await importOriginal<typeof import("node:child_process")>();
  return {
    ...native,
    spawn(
      command: string,
      args: string[],
      opts: { env?: NodeJS.ProcessEnv },
    ): ReturnType<typeof native.spawn> {
      if (command !== "ssh") throw new Error("unexpected child");
      expect(JSON.stringify([args, opts.env])).not.toContain(fixture.password);
      if (opts.env?.SSH_ASKPASS && opts.env.SSH_ASKPASS !== process.execPath)
        fixture.helpers.push(opts.env.SSH_ASKPASS);
      return native.spawn(
        process.execPath,
        ["-e", fixture.script, "--", ...args],
        {
          ...opts,
          env: {
            ...(opts.env ?? process.env),
            NODE_OPTIONS: undefined,
            FIXTURE_NODE_OPTIONS: opts.env?.NODE_OPTIONS,
            FIXTURE_MODE: fixture.mode,
          },
        },
      );
    },
  };
});

let home: string;
const target = { host: "lab" };
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ohbaby-auth-"));
  vi.stubEnv("OHBABY_HOME", home);
  vault.clear();
  fixture.mode = "trusted";
  fixture.helpers = [];
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  const files = await readdir(home);
  await rm(home, { recursive: true, force: true });
  expect(files).not.toContain("leak");
  for (const file of fixture.helpers)
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
});

async function challenge(options?: SshLoginOptions): Promise<SshLoginError> {
  try {
    await testLogin(target, undefined, options);
  } catch (e) {
    if (e instanceof SshLoginError) return e;
    throw e;
  }
  throw new Error("SSH should not be authenticated");
}

it("requires the host's own observation before saving an unknown key", async () => {
  fixture.mode = "new";
  const { code, hostKey } = await challenge();
  expect(code).toBe("UNKNOWN_HOST");
  if (!hostKey) throw new Error("missing key");
  expect(hostKey).toMatchObject({
    host: "lab",
    port: 22,
    keyType: "ssh-ed25519",
  });
  expect(JSON.stringify(hostKey)).not.toContain("AAEC");
  expect(await readdir(home)).toEqual([]);
  expect((await challenge({ trust: { ...hostKey } })).code).toBe("MISMATCH");
  await expect(
    testLogin({ host: "other" }, undefined, { trust: hostKey }),
  ).rejects.toMatchObject({ code: "MISMATCH" });
  expect(await readdir(home)).toEqual([]);
  const next = await challenge({ trust: hostKey });
  expect(next.code).toBe(
    supportsSshPassword() ? "PASSWORD_REQUIRED" : "FAILED",
  );
  const files = await readdir(join(home, "ssh"));
  expect(files).toHaveLength(1);
  expect(await readFile(join(home, "ssh", files[0]), "utf8")).toBe(
    "lab ssh-ed25519 AAEC\n",
  );
  fixture.mode = "changed";
  expect((await challenge()).code).toBe("MISMATCH");
});

it.runIf(supportsSshPassword())(
  "logs in after confirmation and reuses a password only for the same account",
  async () => {
    fixture.mode = "new";
    const { hostKey } = await challenge({ password: fixture.password });
    const id = await testLogin(target, undefined, {
      trust: hostKey,
      password: fixture.password,
    });
    expect(id.account).toBe("alice");
    const signal = new AbortController().signal;
    await expect(
      identify({ ...target, expectedIdentity: id }, signal),
    ).resolves.toMatchObject({ identity: id });
    await expect(testLogin({ ...target, user: "other" })).rejects.toMatchObject(
      { code: "PASSWORD_REQUIRED", login: { host: "lab", account: "other" } },
    );
    expect((await challenge({ password: "wrong" })).code).toBe(
      "PASSWORD_REJECTED",
    );
    await expect(testLogin(target)).resolves.toEqual(id);
    fixture.mode = "revoked";
    expect((await challenge()).code).toBe("PASSWORD_REJECTED");
    expect((await challenge()).code).toBe("PASSWORD_REQUIRED");
  },
);

it.runIf(supportsSshPassword())(
  "binds password requests to the observed host and rejects unrelated prompts",
  async () => {
    const { code, hostKey, login } = await challenge();
    expect(code).toBe("PASSWORD_REQUIRED");
    expect(login).toEqual({ host: "lab", account: "alice" });
    fixture.mode = "changed";
    expect(
      (await challenge({ trust: hostKey, password: fixture.password })).code,
    ).toBe("MISMATCH");
    for (const mode of ["other", "silent", "proxy"]) {
      fixture.mode = mode;
      expect((await challenge({ password: fixture.password })).code).toBe(
        "FAILED",
      );
    }
    expect(await readdir(home)).toEqual([]);
  },
);

it("does not request passwords for key-only accounts", async () => {
  fixture.mode = "disabled";
  expect((await challenge()).code).toBe("FAILED");
});

it("stops before a profile can write IP addresses into the user's known_hosts", async () => {
  fixture.mode = "ip-write";
  expect((await challenge()).code).toBe("UNVERIFIED");
});

it.runIf(supportsSshPassword())(
  "retains verified credentials across the SSH channel idle deadline",
  async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await testLogin(target, undefined, { password: fixture.password });
    vi.advanceTimersByTime(6 * 60_000);
    await expect(testLogin(target)).resolves.toMatchObject({
      account: "alice",
    });
    vi.advanceTimersByTime(24 * 60 * 60_000);
    await expect(testLogin(target)).resolves.toMatchObject({
      account: "alice",
    });
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("persists only a verified password and discards a rejected one", async () => {
  expect(
    (await challenge({ password: "wrong", rememberPassword: true })).code,
  ).toBe("PASSWORD_REJECTED");
  expect(vault.size).toBe(0);
  await testLogin(target, undefined, {
    password: fixture.password,
    rememberPassword: true,
  });
  expect(vault.size).toBe(1);
  await expect(testLogin(target)).resolves.toMatchObject({ account: "alice" });
  await expect(testLogin({ ...target, user: "bob" })).rejects.toMatchObject({
    code: "PASSWORD_REQUIRED",
  });
  fixture.mode = "changed";
  expect((await challenge()).code).toBe("MISMATCH");
  fixture.mode = "revoked";
  expect((await challenge()).code).toBe("PASSWORD_REJECTED");
  expect(vault.size).toBe(0);
  expect((await challenge()).code).toBe("PASSWORD_REQUIRED");
});
it("defers storage until Save and replaces a saved password when Remember is unchecked", async () => {
  let commit: (() => Promise<boolean>) | undefined;
  await testLogin(target, undefined, {
    password: fixture.password,
    rememberPassword: true,
    deferPassword: (save) => {
      commit = save;
    },
  });
  expect(vault.size).toBe(0);
  expect((await challenge()).code).toBe("PASSWORD_REQUIRED");
  expect(await commit?.()).toBe(true);
  expect(vault.size).toBe(1);
  await testLogin(target, undefined, {
    password: fixture.password,
    rememberPassword: false,
  });
  expect(vault.size).toBe(0);
  expect(await readdir(join(home, "ssh"))).toEqual([]);
  await expect(testLogin(target)).resolves.toMatchObject({ account: "alice" });
});

it("keeps a verified password in memory when the store cannot save", async () => {
  fixture.mode = "locked";
  const warning = vi.fn();
  await testLogin(target, undefined, {
    password: fixture.password,
    rememberPassword: true,
    onPasswordSaveFailed: warning,
  });
  expect(warning).toHaveBeenCalledOnce();
  expect(vault.size).toBe(0);
  await expect(testLogin(target)).resolves.toMatchObject({ account: "alice" });
  expect(await readdir(join(home, "ssh"))).toEqual([]);
});

it("orders a forget issued during a save and never writes the secret to the marker", async () => {
  const id = credentialId(["--", "example"]);
  const value = {
    route: "fixture",
    identity: { account: "fixture", fingerprint: "test" },
    password: fixture.password,
  };
  const put = saveCredential(id, value, true);
  const forget = forgetCredential(id);
  expect(await put).toBe(true);
  await forget;
  expect(vault.size).toBe(0);
  expect(await loadCredential(id)).toBeUndefined();
  expect(await saveCredential(id, value, true)).toBe(true);
  expect(await readFile(join(home, "ssh", id + ".remembered"), "utf8")).toBe(
    "",
  );
  await forgetCredential(id);
  expect(await readdir(join(home, "ssh"))).toEqual([]);
});
