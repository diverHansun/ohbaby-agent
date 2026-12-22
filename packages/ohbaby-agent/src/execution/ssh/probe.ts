// These fixed commands run before we know the remote account. Read exactly
// one byte with a remote deadline, even if the host disappears without EOF.
export const unixProbe = String.raw`/bin/bash -c "set -e; printf 'ohbaby-ssh '; id -un; read -r -t 5 -n 1 || exit 31; test x\$REPLY = x1; echo ok"`;

// Windows PowerShell 5.1's ConsoleStream can hang on OpenSSH's redirected
// input. Use a non-owning handle and an unbuffered async FileStream instead.
const windowsScript = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Ohbaby -Name Native -MemberDefinition '[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int id);'
$handle = [Microsoft.Win32.SafeHandles.SafeFileHandle]::new([Ohbaby.Native]::GetStdHandle(-10), $false)
$stdin = [IO.FileStream]::new($handle, [IO.FileAccess]::Read, 1, $true)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::WriteLine('ohbaby-ssh ' + [Security.Principal.WindowsIdentity]::GetCurrent().Name)
$byte = [byte[]]@(0)
$read = $stdin.ReadAsync($byte, 0, 1)
if (!$read.Wait(5000)) { exit 31 }
if ($read.Result -ne 1 -or $byte[0] -ne 49) { exit 32 }
`;

export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
// Only internal bootstrap scripts. The byte following '1' belongs to the
// upload, maintenance JSON or binary protocol, never a buffered shell read.
export function gatedCommand(windows: boolean, script: string): string {
  if (windows)
    return (
      "powershell.exe -NoProfile -NonInteractive -EncodedCommand " +
      Buffer.from(windowsScript + script, "utf16le").toString("base64")
    );
  return (
    "/bin/bash -c " +
    shellQuote(
      "set -e; printf 'ohbaby-ssh '; id -un; IFS= read -r -t 5 -n 1 || exit 31; test x$REPLY = x1 || exit 32; " +
        script,
    )
  );
}
export const windowsProbe = gatedCommand(true, "[Console]::WriteLine('ok')");
