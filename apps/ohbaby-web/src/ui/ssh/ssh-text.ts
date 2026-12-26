import { t, type StaticKey } from "../../i18n/index.js";
import { isDaemonRequestError, isSshRejection } from "../../api/daemon/http.js";
import { readableError } from "../shared/error-text.js";

const BY_CODE: Readonly<Record<string, StaticKey>> = {
  SSH_MANAGEMENT_REQUIRED: "ssh.expired",
  SSH_SELECTION_EXPIRED: "ssh.selectionExpired",
  SSH_DISCONNECTED: "ssh.disconnected",
  SSH_FORGET_FAILED: "ssh.forgetFailed",
  SSH_CONNECTION_EXISTS: "ssh.exists",
  BUSY: "ssh.busy",
  NETWORK: "ssh.network",
  TIMEOUT: "ssh.timeout",
  DISCONNECTED: "ssh.lost",
  INVALID_SSH_REQUEST: "ssh.invalid",
  MISMATCH: "ssh.mismatch",
  UNVERIFIED: "ssh.unverified",
  PASSWORD_REQUIRED: "ssh.passwordRequired",
  PASSWORD_REJECTED: "ssh.rejected",
  ENOENT: "ssh.noFolder",
  EACCES: "ssh.denied",
  ENOTDIR: "ssh.notDirectory",
  EINVAL: "ssh.absolute",
};

export function sshFailureText(code: string): string {
  return t(BY_CODE[code] ?? "ssh.loginFailed");
}

/** The host lacks its own copy of ohbaby-exec; the device is not at fault. */
const HOST_PACKAGE: Readonly<Record<string, StaticKey>> = {
  EXEC_MANIFEST_INVALID: "ssh.manifest",
  EXEC_TARGET_MISSING: "ssh.platform",
  EXEC_BINARY_MISSING: "ssh.binary",
  // Older hosts use one code for all three.
  MISSING_PACKAGE: "ssh.package",
};

/** How a device is written: the port only when the user set one. */
export function sshAddress(target: {
  readonly host: string;
  readonly port?: number;
}): string {
  return target.port === undefined
    ? target.host
    : `${target.host}:${String(target.port)}`;
}

/** What to tell the user about a failed SSH request. */
export function sshErrorText(error: unknown): string {
  if (isDaemonRequestError(error)) {
    // The host can find this out before it even logs in.
    const hostPackage =
      error.stage === "deploy" && error.code !== undefined
        ? HOST_PACKAGE[error.code]
        : undefined;
    if (hostPackage !== undefined)
      return t(hostPackage) + " " + t("ssh.prepare");
    // Past the login, the host sets up its helper on the device.
    if (
      error.stage !== undefined &&
      ["preflight", "deploy", "start", "handshake"].includes(error.stage) &&
      error.code !== "TIMEOUT" &&
      error.code !== "DISCONNECTED"
    )
      return t("ssh.setupFailed", {
        stage: error.stage,
        code: error.code ?? "FAILED",
      });
    if (error.stage === "login" && error.code === "FAILED")
      return t("ssh.loginFailed");
    const known = error.code === undefined ? undefined : BY_CODE[error.code];
    if (known !== undefined) return t(known);
  }
  return readableError(error instanceof Error ? error.message : String(error));
}

/** Any action's error; one from an SSH device in the words of its cards. */
export function actionErrorText(error: unknown): string {
  if (isSshRejection(error)) return sshErrorText(error);
  return error instanceof Error ? error.message : String(error);
}

/** An error inside the folder list; the login behind it still works. */
export function isBrowseError(error: unknown): boolean {
  return isDaemonRequestError(error) && error.stage === "browse";
}

export interface PathCrumb {
  readonly label: string;
  readonly directory: string;
}

/**
 * Steps to a folder on a device. `Home` always comes first; a folder outside
 * it continues from the filesystem root.
 */
export function remoteCrumbs(directory: string, home: string): PathCrumb[] {
  const crumbs: PathCrumb[] = [{ label: t("ssh.home"), directory: home }];
  if (directory === home) return crumbs;
  const separator = /^[a-z]:\\/iu.test(directory) ? "\\" : "/";
  const inside = directory.startsWith(
    home.endsWith(separator) ? home : home + separator,
  );
  let current = home;
  if (!inside) {
    current = separator === "\\" ? directory.slice(0, 3) : "/";
    crumbs.push({ label: current, directory: current });
  }
  for (const segment of directory
    .slice(current.length)
    .split(separator)
    .filter(Boolean)) {
    current = current.endsWith(separator)
      ? current + segment
      : current + separator + segment;
    crumbs.push({ label: segment, directory: current });
  }
  return crumbs;
}
