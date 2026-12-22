import { binaryName, type Artifact } from "./release.js";

// Only fixed commands and validated identifiers cross this boundary. Resolve
// the user's directory on the target, including on a different host OS.
const unixRoot = String.raw`
umask 077
case "$OHBABY_HOME" in /*) r="$OHBABY_HOME";; *) r="$HOME/.ohbaby";; esac
[[ "$r" == /* ]] || exit 40
r="$r/execute"
for dir in "$r" "$r/copies" "$r/locks"; do [[ ! -L "$dir" ]] || exit 40; done
if command -v sha256sum >/dev/null; then hash(){ sha256sum < "$1"; }
elif command -v shasum >/dev/null; then hash(){ shasum -a 256 < "$1"; }
else exit 40; fi
`;
const winRoot = String.raw`
$r=$env:OHBABY_HOME
if ($r -notmatch '^[a-z]:[\\/]') {$r="$HOME\.ohbaby"}
$r="$r\execute"
foreach($p in @($r,"$r\copies","$r\locks")){if ((Test-Path -LiteralPath $p) -and ((Get-Item -Force -LiteralPath $p).Attributes -band 1024)){exit 40}}
`;

// A missing memory estimate is non-fatal. Report KiB, including the lower
// cgroup budget if the service runs in a constrained Linux container.
const memory = String.raw`
m=unknown
if [[ -r /proc/meminfo ]]; then
  m=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo) || m=unknown
  c=/sys/fs/cgroup
  group=$(awk -F: '$1=="0"{print $3}' /proc/self/cgroup 2>/dev/null) || group=
  if [[ "$group" == /* && "$group" != *..* && -r "$c$group/memory.max" ]]; then c="$c$group"; fi
  if [[ -r $c/memory.max && -r $c/memory.current ]]; then
    limit=$(cat "$c/memory.max") && used=$(cat "$c/memory.current") || limit=max
    if [[ $limit =~ ^[0-9]+$ && $used =~ ^[0-9]+$ ]]; then
      left=$(( (limit-used)/1024 )); (( left >= 0 )) || left=0
      if [[ ! $m =~ ^[0-9]+$ ]] || (( left < m )); then m=$left; fi
    fi
  fi
fi
`;
export function inspectScript(windows: boolean): string {
  if (windows)
    return (
      winRoot +
      String.raw`
Get-Command Get-FileHash -ErrorAction Stop | Out-Null
$m='unknown'
try{$m=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory}catch{}
[Console]::WriteLine("Windows $env:PROCESSOR_ARCHITECTURE $m")
$f="$r\install.json"
if(Test-Path -LiteralPath $f){
  $s=[IO.File]::Open($f,'Open','Read',([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try {if(!$s.Length -or $s.Length -gt 1048576){exit 41};$s.CopyTo([Console]::OpenStandardOutput())} finally {$s.Dispose()}
}
`
    );
  return (
    unixRoot +
    memory +
    String.raw`
printf '%s %s %s\n' "$(uname -s)" "$(uname -m)" "$m"
f="$r/install.json"
if [[ -e $f || -L $f ]]; then
  [[ -f $f && ! -L $f && -s $f ]] || exit 41
  cat "$f"
fi
`
  );
}

type Action =
  | "upload"
  | "verify"
  | "managed"
  | "maintain"
  | "fallback"
  | "discard";
export function copyScript(
  item: Artifact & { id: string },
  action: Action,
  bytes = 0,
): string {
  const { id, sha256, platform } = item;
  if (
    !/^[0-9a-f]{32}$/u.test(id) ||
    !/^[0-9a-f]{64}$/u.test(sha256) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    throw new Error("Invalid copy");
  const command = action === "maintain" ? "--maintain" : "--managed";
  const flag = action === "fallback" ? " --fallback" : "";
  const name = binaryName(platform);
  if (platform === "win32") {
    const prefix =
      winRoot +
      String.raw`
$d="$r\copies${"\\"}${id}"
$f="$d${"\\"}${name}"
$l="$r\locks${"\\"}${id}.lock"
`;
    if (action === "upload")
      return (
        prefix +
        String.raw`
[IO.Directory]::CreateDirectory("$r\locks") | Out-Null
if([IO.DriveInfo]::new([IO.Path]::GetPathRoot($r)).AvailableFreeSpace -lt ${bytes + 1048576}){exit 42}
New-Item -ItemType Directory -Path $d -ErrorAction Stop | Out-Null
try{
  $s=[IO.File]::Open("$d\part",'CreateNew','Write')
  try{[Console]::Write('1');$stdin.CopyTo($s)}finally{$s.Dispose()}
  if((Get-FileHash -LiteralPath "$d\part").Hash -ne '${sha256}'){exit 43}
  [IO.File]::Open($l,'CreateNew','Write').Dispose(); $createdLock=$true
  [IO.File]::Move("$d\part",$f)
}finally{if(!(Test-Path -LiteralPath $f)){if($createdLock){[IO.File]::Delete($l)};[IO.File]::Delete("$d\part");[IO.Directory]::Delete($d)}}
`
      );
    if (action === "discard")
      return (
        prefix +
        String.raw`
[IO.File]::Delete($f);[IO.File]::Delete($l);[IO.Directory]::Delete($d)
`
      );
    const checked =
      prefix +
      String.raw`
if(!(Test-Path -LiteralPath $f) -and !(Test-Path -LiteralPath $l)){exit 44}
if(!(Test-Path -LiteralPath $l -PathType Leaf) -or !(Test-Path -LiteralPath $f -PathType Leaf) -or (Get-FileHash -LiteralPath $f).Hash -ne '${sha256}'){exit 43}
`;
    if (action === "verify") return checked;
    return (
      checked +
      String.raw`
$p=[Diagnostics.ProcessStartInfo]::new($f,'${command} "'+$r+'" ${id}${flag}')
$p.UseShellExecute=$false
try{$child=[Diagnostics.Process]::Start($p)}catch{exit 45}
$child.WaitForExit()
exit $child.ExitCode
`
    );
  }
  const prefix =
    unixRoot +
    String.raw`
d="$r/copies/${id}"
l="$r/locks/${id}.lock"
f="$d/${name}"
[[ ! -L "$d" && ! -L "$l" && ! -L "$f" ]] || exit 43
`;
  if (action === "upload")
    return (
      prefix +
      String.raw`
mkdir -p "$r/copies" "$r/locks"
free=$(df -Pk "$r" | awk 'END {print $4}')
if [[ $free =~ ^[0-9]+$ ]] && (( free < ${Math.ceil(bytes / 1024) + 1024} )); then exit 42; fi
mkdir "$d"
trap 'rm -f "$d/part"; rmdir "$d" 2>/dev/null || :' EXIT
exec 3> "$d/part"
printf 1
cat >&3
exec 3>&-
sum=$(hash "$d/part")
[[ "$sum" == '${sha256} '* ]] || exit 43
chmod 700 "$d/part"
(set -C; : > "$l")
mv "$d/part" "$f" || { rm -f "$l"; exit 43; }
trap - EXIT
`
    );
  if (action === "discard") return prefix + `rm -f "$f" "$l"; rmdir "$d"`;
  const checked =
    prefix +
    String.raw`
if [[ ! -e $f && ! -e $l ]]; then exit 44; fi
[[ -f $l && -f $f && -x $f ]] || exit 43
sum=$(hash "$f")
[[ "$sum" == '${sha256} '* ]] || exit 43
`;
  if (action === "verify") return checked;
  return checked + `exec "$f" ${command} "$r" ${id}${flag}`;
}
