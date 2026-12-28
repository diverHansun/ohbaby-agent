import { isAbsolute } from "node:path";
// eslint-disable-next-line no-restricted-imports -- Audited light entry: a standalone script that must not load the agent runtime.
import { matchRecordedProcess } from "ohbaby-agent/process-identity";
// eslint-disable-next-line no-restricted-imports -- Audited light entry: a standalone script that must not load the server runtime.
import { inspectInstallation } from "ohbaby-server/startup-records";

// The install scripts run this file with the private Node of an installed
// version and OHBABY_HOME set. It prints one word and exits 0 only if the
// records allow an installation. Reading is all it does.

const home = process.env.OHBABY_HOME?.trim();
const kind =
  home && isAbsolute(home)
    ? (await inspectInstallation({ home, matchProcess: matchRecordedProcess }))
        .kind
    : "blocked";
process.stdout.write(`${kind}\n`);
process.exitCode = kind === "blocked" ? 1 : 0;
