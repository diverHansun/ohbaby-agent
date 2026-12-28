export const LINUX_PS_REQUIRED =
  "Terminal process inspection requires /bin/ps. Install procps and check that ps supports session IDs.";

export class TerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 500 | 503,
    readonly process?: string,
  ) {
    super(message);
    this.name = "TerminalError";
  }
}
