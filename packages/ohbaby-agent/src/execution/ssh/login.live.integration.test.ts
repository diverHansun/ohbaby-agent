import { expect, it } from "vitest";
import { testLogin } from "./index.js";

// Opt in with OHBABY_SSH_TEST_HOST=<trusted alias>. Never scan every local target.
const host = process.env.OHBABY_SSH_TEST_HOST;
it.runIf(host)(
  "verifies the selected host and refuses changed bindings",
  async () => {
    if (!host) return;
    const identity = await testLogin({ host });
    expect(identity.fingerprint.startsWith("SHA256:")).toBe(true);
    expect(identity.account.length).toBeGreaterThan(0);
    const repeated = await testLogin({ host, expectedIdentity: identity });
    expect(repeated.account === identity.account).toBe(true);
    expect(repeated.fingerprint === identity.fingerprint).toBe(true);
    for (const expectedIdentity of [
      { ...identity, account: identity.account + "-different" },
      { ...identity, fingerprint: "SHA256:" + "A".repeat(43) },
    ]) {
      await expect(testLogin({ host, expectedIdentity })).rejects.toMatchObject(
        {
          stage: "identity",
          code: "MISMATCH",
        },
      );
    }
  },
  250_000,
);
