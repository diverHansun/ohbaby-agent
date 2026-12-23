import { isDaemonRequestError, isSshRejection } from "../../api/daemon/http.js";
import { readableError } from "../shared/error-text.js";

const BY_CODE: Readonly<Record<string, string>> = {
  SSH_MANAGEMENT_REQUIRED:
    "This page can no longer manage SSH. Reload it and try again.",
  SSH_SELECTION_EXPIRED: "This took too long. Connect again.",
  SSH_DISCONNECTED: "This chat is disconnected. Resume it first.",
  BUSY: "Too many SSH logins at once. Try again in a moment.",
  TIMEOUT: "The device didn't answer in time.",
  DISCONNECTED: "The connection to the device was lost.",
  INVALID_SSH_REQUEST: "Check the host and port.",
  MISMATCH:
    "This isn't the device you connected to before: its host key or account changed. Nothing was sent to it.",
  UNVERIFIED: "Couldn't verify this device or its account.",
  PASSWORD_REQUIRED: "This device needs your account password.",
  PASSWORD_REJECTED: "The device didn't accept this password.",
  ENOENT: "This folder doesn't exist on the device.",
  EACCES: "Your account can't open this folder.",
  ENOTDIR: "This is a file, not a folder.",
  EINVAL: "Enter a full path, for example /srv/app.",
};

const PREPARE_HOST =
  "Reinstall ohbaby there, or run pnpm exec:prepare in a source checkout, then try again.";

/** The host lacks its own copy of ohbaby-exec; the device is not at fault. */
const HOST_PACKAGE: Readonly<Record<string, string>> = {
  EXEC_MANIFEST_INVALID: `The ohbaby-exec manifest is missing or invalid on the computer running ohbaby. ${PREPARE_HOST}`,
  EXEC_TARGET_MISSING: `The ohbaby-exec package on the computer running ohbaby doesn't include this device's platform. ${PREPARE_HOST}`,
  EXEC_BINARY_MISSING: `The ohbaby-exec program for this device's platform is missing on the computer running ohbaby. ${PREPARE_HOST}`,
  // Older hosts use one code for all three.
  MISSING_PACKAGE: `ohbaby-exec is missing or incomplete on the computer running ohbaby. ${PREPARE_HOST}`,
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
    if (hostPackage !== undefined) return hostPackage;
    // Past the login, the host sets up its helper on the device.
    if (
      error.stage !== undefined &&
      ["preflight", "deploy", "start", "handshake"].includes(error.stage) &&
      error.code !== "TIMEOUT" &&
      error.code !== "DISCONNECTED"
    )
      return `Logged in, but this device couldn't be set up for ohbaby (${error.stage}: ${error.code ?? "FAILED"}).`;
    if (error.stage === "login" && error.code === "FAILED")
      return "Couldn't log in. Check the address and your SSH key or password. If you changed this device's host key, check its record in known_hosts too.";
    const known = error.code === undefined ? undefined : BY_CODE[error.code];
    if (known !== undefined) return known;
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
  const crumbs: PathCrumb[] = [{ label: "Home", directory: home }];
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
