import { join } from "node:path";
import { resolveOhbabyHome } from "../../../paths/index.js";

export function getHistoryJsonPath(): string {
  return join(resolveOhbabyHome(), "tools", "history.json");
}
