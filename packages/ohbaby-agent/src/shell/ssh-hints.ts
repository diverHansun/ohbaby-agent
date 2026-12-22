/** Presentation only. Never use a command's spelling to grant access or route it. */
export function simpleSshTarget(command: unknown): string | undefined {
  if (typeof command !== "string") return;
  const match = /^ssh[ \t]+(\w[\w.-]*(?:@\w[\w.-]*)?)(?:[ \t]+(\S.*))?$/u.exec(
    command,
  );
  if (!match) return;
  const remote = match[2];
  if (remote) {
    const text =
      remote.startsWith("'") && remote.endsWith("'")
        ? remote.slice(1, -1)
        : remote;
    if (!/^[\w./][\w./:@ \t-]*$/u.test(text)) return;
  }
  return match[1];
}

export function sshResultHint(
  command: unknown,
  result: {
    readonly status: string | null;
    readonly exitCode?: number | null;
    readonly signal?: string | null;
  },
  output: string,
): string {
  const { status, signal, exitCode } = result;
  if (
    !status ||
    status === "running" ||
    status === "completed" ||
    !simpleSshTarget(command)
  )
    return "";
  if (
    status === "cancelled" ||
    status === "timed_out" ||
    status === "lost" ||
    signal
  )
    return "Only the local SSH client is managed. The remote command may still be running. Check its state before retrying.";
  // Remote commands can also exit 255 or print client-like diagnostics.
  if (exitCode !== 255) return "";
  let advice = "";
  if (
    /host key verification failed|remote host identification has changed/iu.test(
      output,
    )
  )
    advice =
      "independently verify the host key with the device owner. Keep host key checks enabled.";
  else if (
    /permission denied \(|too many authentication failures|authentication failed/iu.test(
      output,
    )
  )
    advice = "check the SSH account and non-interactive login credentials.";
  else if (
    /could not resolve hostname|connection refused|connection timed out|no route to host|network is unreachable|connection reset/iu.test(
      output,
    )
  )
    advice = "check the SSH destination and network connection.";
  const hint = advice
    ? ` If this message came from the local SSH client, ${advice}`
    : "";
  return `SSH exited with code 255.${hint} Verify the remote state before retrying.`;
}
