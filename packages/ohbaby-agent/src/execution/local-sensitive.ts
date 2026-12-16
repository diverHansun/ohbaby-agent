import path from "node:path";
import {
  resolveOhbabyDataRoot,
  resolveOhbabyHome,
} from "../paths/ohbaby-home.js";
import { activeDatabasePath } from "../services/database/index.js";
import type { SensitiveLocations } from "../sandbox/denylist.js";
export function localSensitiveLocations(): SensitiveLocations {
  const env = process.env;
  const database = activeDatabasePath();
  const gh =
    env.GH_CONFIG_DIR ??
    (env.XDG_CONFIG_HOME
      ? path.join(env.XDG_CONFIG_HOME, "gh")
      : env.APPDATA
        ? path.join(env.APPDATA, "GitHub CLI")
        : undefined);
  return {
    config: resolveOhbabyHome(),
    data: resolveOhbabyDataRoot(),
    database: database === ":memory:" ? database : path.resolve(database),
    credentials: [
      ...(env.KUBECONFIG?.split(path.delimiter) ?? []),
      env.NPM_CONFIG_USERCONFIG,
      gh && path.join(gh, "hosts.yml"),
      env.DOCKER_CONFIG && path.join(env.DOCKER_CONFIG, "config.json"),
    ]
      .filter((v): v is string => !!v)
      .map((v) => path.resolve(v)),
  };
}
