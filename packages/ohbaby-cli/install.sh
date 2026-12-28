#!/bin/sh
# ohbaby-prepare-v1
# The desktop app looks for the line above before it sets OHBABY_PREPARE_ONLY=1.

fail() {
    printf 'ohbaby installer: %s\n' "$*" >&2
    exit 1
}

warn() {
    printf 'ohbaby installer: %s\n' "$*" >&2
}

# Display state is decided once. Progress goes to stderr and is drawn only on a
# terminal. Colour follows NO_COLOR and TERM=dumb for each stream separately.
init_display() {
    term_is_dumb=0
    if [ "${TERM:-}" = dumb ]; then term_is_dumb=1; fi
    draw_progress_bar=0
    if [ -t 2 ] && [ "$term_is_dumb" = 0 ]; then draw_progress_bar=1; fi
    case "${COLORTERM:-}" in
        truecolor|24bit) gold='\033[38;2;212;162;79m' ;;
        *) gold='\033[33m' ;;
    esac
    out_gold=
    out_reset=
    err_gold=
    err_dim=
    err_reset=
    if [ -z "${NO_COLOR:-}" ] && [ "$term_is_dumb" = 0 ]; then
        if [ -t 1 ]; then out_gold=$gold; out_reset='\033[0m'; fi
        if [ -t 2 ]; then err_gold=$gold; err_dim='\033[2m'; err_reset='\033[0m'; fi
    fi
    # Octal escapes keep this file ASCII. U+2501 and U+2500 need a UTF-8 locale.
    case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
        *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) bar_done='\342\224\201' bar_todo='\342\224\200' ;;
        *) bar_done='#' bar_todo='-' ;;
    esac
}

stage() {
    printf "$out_gold%s$out_reset %s\\n" "[$1/$stage_count]" "$2"
}

home_path() {
    case "$1" in
        "$HOME"/*) printf '~%s\n' "${1#"$HOME"}" ;;
        *) printf '%s\n' "$1" ;;
    esac
}

file_bytes() {
    if [ -f "$1" ]; then LC_ALL=C ls -ln "$1" | awk '{print $5}'; else printf '0\n'; fi
}

# 1 MB is 1,048,576 bytes, shown with one decimal place.
megabytes() {
    tenths=$(( ($1 * 10 + 524288) / 1048576 ))
    printf '%s.%s\n' "$(( tenths / 10 ))" "$(( tenths % 10 ))"
}

# Only the response after the last status line counts. Redirects write their own
# headers first, with the length of their short body, so a 3xx length is ignored.
content_length() {
    length=$(awk '
        /^HTTP\// { length_value = ""; redirect = ($2 ~ /^3/) }
        !redirect && tolower($1) == "content-length:" { length_value = $2; sub(/\r$/, "", length_value) }
        END { print length_value }
    ' "$1" 2>/dev/null) || length=
    case "$length" in ''|0*|*[!0-9]*) length=0 ;; esac
    printf '%s\n' "$length"
}

terminal_columns() {
    size=$( ( stty size </dev/tty ) 2>/dev/null ) || size=
    columns=${size##* }
    case "$columns" in ''|0|*[!0-9]*) columns=${COLUMNS:-} ;; esac
    case "$columns" in ''|0|*[!0-9]*) columns=80 ;; esac
}

draw_progress() {
    received=$1
    total=$2
    if [ "$total" -le 0 ]; then
        printf '\r      %s MB\033[K' "$(megabytes "$received")" >&2
        return 0
    fi
    percent=$(( received * 100 / total ))
    if [ "$percent" -gt 100 ]; then percent=100; fi
    sizes="$(megabytes "$received") / $(megabytes "$total") MB"
    if [ "$columns" -lt 60 ]; then
        printf '\r      %3d%%  %s\033[K' "$percent" "$sizes" >&2
        return 0
    fi
    filled=$(( percent * 24 / 100 ))
    done_cells=
    todo_cells=
    cell=0
    while [ "$cell" -lt 24 ]; do
        if [ "$cell" -lt "$filled" ]; then done_cells="$done_cells$bar_done"; else todo_cells="$todo_cells$bar_todo"; fi
        cell=$(( cell + 1 ))
    done
    printf "\\r      $err_gold$done_cells$err_reset$err_dim$todo_cells$err_reset %3d%%  %s\\033[K" \
        "$percent" "$sizes" >&2
}

version_is_safe() {
    case "$1" in ''|*[!0-9A-Za-z.-]*) return 1 ;; esac
    printf '%s\n' "$1" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
}

pid_is_valid() {
    case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
    [ "${#1}" -le 10 ] && [ "$1" -le 2147483647 ]
}

# Shell kill reports both ESRCH and EPERM as failure. Only ESRCH is evidence
# the process exited. Leave unrecognized failures for the user to inspect.
process_is_gone() {
    pid_is_valid "$1" || return 1
    if probe=$(LC_ALL=C kill -0 "$1" 2>&1); then return 1; fi
    case "$probe" in *'No such process') return 0 ;; *) return 1 ;; esac
}

# Prints the private Node recorded for an installed release.
release_node() (
    version_is_safe "$1" || exit 1
    release_runtime=$(cat "$install_dir/releases/$1/node-version" 2>/dev/null) || exit 1
    version_is_safe "$release_runtime" || exit 1
    private_node="$install_dir/runtime/node-v$release_runtime/bin/node"
    [ -x "$private_node" ] || exit 1
    printf '%s\n' "$private_node"
)

daemon_json_node() {
    command -v node || release_node "$(cat "$install_dir/current" 2>/dev/null)"
}

# Prints the recorded PID, followed by "marked" when the record also holds the
# creation marker that can tell a reused PID apart. Prints nothing for a final
# state in the older format without a PID.
# Use a JSON reader only if there is existing daemon metadata. A clean install
# without Node, Perl or Python does not need one.
daemon_record_pid() {
    if command -v perl >/dev/null 2>&1 && perl -MJSON::PP -e 1 2>/dev/null; then
        perl -MJSON::PP -e '
            my ($kind, $path) = @ARGV;
            open my $file, "<", $path or die;
            local $/;
            my $record = decode_json(<$file>);
            die unless ref($record) eq "HASH";
            my $status = $record->{status} // "";
            if ($kind eq "lock") {
                die unless encode_json($record->{startedAt}) =~ /^-?[0-9]/ &&
                    encode_json($record->{token}) =~ /^"/ && $record->{token} =~ /\S/;
            } else {
                die unless $status =~ /\A(?:running|stopping|stopped|crashed)\z/ &&
                    encode_json($record->{updatedAt}) =~ /^-?[0-9]/;
                if ($status eq "running") {
                    die unless encode_json($record->{host}) =~ /^".+"/ &&
                        encode_json($record->{port}) =~ /^[0-9]+$/ &&
                        encode_json($record->{authToken}) =~ /^".+"/;
                }
                exit 0 if $status =~ /\A(?:stopped|crashed)\z/ && !exists $record->{pid};
            }
            my $pid = encode_json($record->{pid});
            die unless $pid =~ /\A[1-9][0-9]*\z/;
            my $marked = exists $record->{startToken};
            die if $marked && !(encode_json($record->{startToken}) =~ /^"/ && $record->{startToken} =~ /\S/);
            print $pid, $marked ? " marked" : "";
        ' "$1" "$2"
    elif json_node=$(daemon_json_node); then
        "$json_node" -e '
            const [kind, path] = process.argv.slice(1);
            const record = JSON.parse(require("node:fs").readFileSync(path, "utf8"));
            const text = (value) => typeof value === "string" && value.length > 0;
            if (!record || Array.isArray(record) || typeof record !== "object") process.exit(1);
            const { pid, status, updatedAt, startedAt, startToken, token, host, port, authToken } = record;
            if (kind === "lock") {
                if (!Number.isFinite(startedAt) || !text(token) || !token.trim()) process.exit(1);
            } else {
                if (!["running", "stopping", "stopped", "crashed"].includes(status) ||
                    !Number.isFinite(updatedAt)) process.exit(1);
                if (status === "running" &&
                    (!text(host) || !Number.isInteger(port) || !text(authToken))) process.exit(1);
                if ((status === "stopped" || status === "crashed") && pid === undefined) process.exit(0);
            }
            if (!Number.isSafeInteger(pid) || pid <= 0) process.exit(1);
            if (startToken !== undefined && (!text(startToken) || !startToken.trim())) process.exit(1);
            console.log(startToken === undefined ? String(pid) : `${pid} marked`);
        ' "$1" "$2"
    elif command -v python3 >/dev/null 2>&1; then
        python3 - "$1" "$2" <<'PY'
import json
import math
import sys

kind, path = sys.argv[1:]
with open(path, encoding="utf-8") as source:
    record = json.load(source)

def number(value):
    return type(value) in (int, float) and math.isfinite(value)

def text(value):
    return isinstance(value, str) and bool(value)

status = record.get("status")
if kind == "lock":
    if not number(record.get("startedAt")) or not (
        text(record.get("token")) and record["token"].strip()
    ):
        sys.exit(1)
else:
    if status not in ("running", "stopping", "stopped", "crashed") or not number(record.get("updatedAt")):
        sys.exit(1)
    if status == "running" and not (
        text(record.get("host")) and type(record.get("port")) is int and text(record.get("authToken"))
    ):
        sys.exit(1)
    if status in ("stopped", "crashed") and "pid" not in record:
        sys.exit(0)
pid = record.get("pid")
if type(pid) is not int or pid <= 0:
    sys.exit(1)
marked = "startToken" in record
if marked and not (text(record["startToken"]) and record["startToken"].strip()):
    sys.exit(1)
print(f"{pid} marked" if marked else pid)
PY
    else
        return 1
    fi
}

# Returns 1 only if the file is absent. Anything unreadable ends the subshell.
daemon_file_exists() {
    # Reports in the older format carry the instance token in their name.
    case "$1" in
        */daemon-state.json.shutdown-*) shown="$ohbaby_home/server/daemon-state.json.shutdown-*.json" ;;
        *) shown=$1 ;;
    esac
    if ! metadata_status=$(LC_ALL=C ls -d "$1" 2>&1); then
        case "$metadata_status" in *'No such file or directory') return 1 ;; esac
        fail "Cannot inspect daemon metadata at $shown."
    fi
    [ -f "$1" ] && [ -r "$1" ] || fail "Cannot read daemon metadata at $shown. Check its permissions, then retry."
}

# Prints a digest of every record that exists. Comparing two results shows that
# a service started, stopped or wrote its report in between.
daemon_snapshot() (
    for metadata in "$ohbaby_home/server/daemon-state.json" "$ohbaby_home/server/daemon.pid" \
        "$ohbaby_home/server/daemon-shutdown.json" "$ohbaby_home/server/daemon-state.json.shutdown-"*.json; do
        daemon_file_exists "$metadata" || continue
        digest=$(file_sha256 "$metadata") || fail "Cannot compute SHA-256 for $shown."
        printf '%s %s\n' "$digest" "${metadata##*/}"
    done
)

# Asks the read-only checker of the first given release that ships one. Prints
# its answer only if it allows an installation. Returns 2 if none has a checker.
daemon_verdict() (
    for candidate in "$@"; do
        checker_node=$(release_node "$candidate") || continue
        checker="$install_dir/releases/$candidate/node_modules/ohbaby-cli/dist/daemon-check.js"
        [ -f "$checker" ] || continue
        verdict=$(OHBABY_HOME="$ohbaby_home" "$checker_node" "$checker" 2>/dev/null) || exit 1
        case "$verdict" in clear|notice|risk) ;; *) exit 1 ;; esac
        printf '%s\n' "$verdict"
        exit 0
    done
    exit 2
)

# The arguments name the releases whose checker may recognise a reused PID.
check_daemon() (
    suspect=
    state_without_pid=0
    # Startup acquires the PID lock before publishing state. Read the lock last.
    for kind in state lock; do
        metadata="$ohbaby_home/server/daemon-state.json"
        if [ "$kind" = lock ]; then metadata="$ohbaby_home/server/daemon.pid"; fi
        daemon_file_exists "$metadata" || continue
        record=$(daemon_record_pid "$kind" "$metadata" 2>/dev/null) ||
            fail "Cannot parse daemon metadata at $metadata. Keep the file and check the logs in $log_dir. A private Node, Perl (JSON::PP) or Python 3 is needed to read it."
        pid=${record%% *}
        if [ -z "$pid" ]; then
            state_without_pid=1
        elif ! process_is_gone "$pid"; then
            suspect="Daemon process $pid is still running or cannot be verified ($metadata). Save your work, quit the ohbaby app or press Ctrl+C in the terminal running ohbaby serve, then retry."
            [ "$record" != "$pid" ] || fail "$suspect"
        elif [ "$state_without_pid" = 1 ]; then
            fail "Cannot verify which service wrote $ohbaby_home/server/daemon-state.json while $metadata exists. Keep both files and check the logs in $log_dir."
        fi
    done
    [ -z "$suspect" ] || daemon_verdict "$@" >/dev/null || fail "$suspect"
)

# Covers releases without a checker. install.ps1 holds the same program.
read_cleanup_report() {
    OHBABY_HOME="$ohbaby_home" "$node_dir/bin/node" - 2>/dev/null <<'JS'
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const read = (name) => {
  try {
    return JSON.parse(readFileSync(join(process.env.OHBABY_HOME, 'server', name), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') process.exit(1);
  }
};
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const state = read('daemon-state.json');
const lock = read('daemon.pid');
const found = [read('daemon-shutdown.json')];
for (const token of [state?.pidToken, lock?.token].filter(text)) {
  // The older format names the file after its instance.
  const report = read('daemon-state.json.shutdown-' + encodeURIComponent(token) + '.json');
  if (report && report.pidToken !== token) process.exit(1);
  found.push(report);
}
const reports = found.filter((report) => report !== undefined);
const valid = (report) => Number.isSafeInteger(report?.pid) && report.pid > 0 && text(report.pidToken) &&
  Number.isFinite(report.recordedAt) &&
  ['confirmed', 'unconfirmed'].includes(report.cleanup?.status) &&
  Array.isArray(report.cleanup.errors) && report.cleanup.errors.every((error) => typeof error === 'string');
const named = (state?.pid ?? state?.pidToken) !== undefined;
if (!reports.every(valid) || (named && !text(state.pidToken))) process.exit(1);
// One instance cannot have two PIDs or two creation markers.
const runs = [...reports, state, lock && { ...lock, pidToken: lock.token }].filter((run) => run?.pidToken);
if (runs.some((one) => runs.some((other) => one.pidToken === other.pidToken && (one.pid !== other.pid ||
  (one.startToken && other.startToken && one.startToken !== other.startToken))))) process.exit(1);
const confirmed = (report) => report?.cleanup.status === 'confirmed';
const clean = state
  ? (!lock || lock.token === state.pidToken) &&
    confirmed(reports.find((report) => report.pidToken === state.pidToken))
  : !lock && reports.every(confirmed);
console.log(clean ? 'clear' : 'notice');
JS
}

# Runs right before switching, once the private Node can read the report. An
# unclean exit is only worth a reminder here. Damaged or changed records stop.
review_daemon_records() {
    verdict=clear
    if [ -n "$daemon_records" ]; then
        verdict_status=0
        verdict=$(daemon_verdict "$version" "$previous") || verdict_status=$?
        if [ "$verdict_status" = 2 ]; then verdict=$(read_cleanup_report) || verdict=; fi
        [ -n "$verdict" ] ||
            fail "Cannot verify the last ohbaby service from daemon-state.json, daemon.pid and daemon-shutdown.json in $ohbaby_home/server. ohbaby $version was not activated. Keep these files, check the logs in $log_dir, then retry."
    fi
    latest_records=$(daemon_snapshot) || exit 1
    [ "$latest_records" = "$daemon_records" ] ||
        fail "The service records in $ohbaby_home/server changed during the installation. ohbaby $version was not activated. Quit ohbaby, then retry."
    if [ "$verdict" != clear ]; then
        warn "The last ohbaby service did not confirm its cleanup. Tasks may still be running, and this installation does not stop them."
    fi
}

normalize_directory() {
    case "$1" in /*) ;; *) return 1 ;; esac
    case "$1" in *'
'*) return 1 ;; esac
    printf '%s\n' "$1" | awk -F / '{
        depth = 0
        for (i = 1; i <= NF; i++) {
            if ($i == "" || $i == ".") continue
            if ($i == "..") { if (depth > 0) depth--; continue }
            parts[++depth] = $i
        }
        if (depth == 0) printf "/"
        for (i = 1; i <= depth; i++) printf "/%s", parts[i]
    }'
}

select_platform() {
    os=$(uname -s)
    arch=$(uname -m)
    case "$os" in
        Darwin)
            os=darwin
            if [ "$arch" = x86_64 ] &&
                [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || :)" = 1 ]; then
                arch=arm64
            fi ;;
        Linux)
            os=linux
            libc=$(LC_ALL=C ldd --version 2>&1 || :)
            if ! printf '%s\n' "$libc" | grep -Eqi 'glibc|GNU libc|GNU C Library'; then
                fail "The installer requires glibc on Linux. Install a compatible Node.js 24 and use npm install -g ohbaby-cli."
            fi ;;
        *) fail "Unsupported operating system: $os. Install Node.js 24 and use npm install -g ohbaby-cli." ;;
    esac
    case "$arch" in
        x86_64|amd64) arch=x64 ;;
        arm64|aarch64) arch=arm64 ;;
        *) fail "Unsupported architecture: $arch. Install Node.js 24 and use npm install -g ohbaby-cli." ;;
    esac
}

require_stale_install_lock() {
    [ -f "$install_lock/pid" ] && [ ! -L "$install_lock/pid" ] ||
        fail "Install lock is incomplete or invalid at $install_lock."
    if ! lock_pid=$(cat "$install_lock/pid" 2>/dev/null) || ! process_is_gone "$lock_pid"; then
        fail "Install lock is active or cannot be verified at $install_lock."
    fi
}

create_lock_directory() (
    # Some uutils mkdir releases return success when another process created
    # the directory first. Only an actual creation prints the verbose message.
    output=$(mkdir -v "$1" 2>/dev/null) && [ -n "$output" ]
)

take_install_lock() {
    if [ -e "$reclaim_lock" ] || [ -L "$reclaim_lock" ]; then
        fail "Install recovery lock exists at $reclaim_lock. Confirm no install or uninstall is running before removing it."
    fi
    if ! create_lock_directory "$install_lock"; then
        [ -d "$install_lock" ] && [ ! -L "$install_lock" ] ||
            fail "Cannot create install lock at $install_lock."
        require_stale_install_lock
        create_lock_directory "$reclaim_lock" ||
            fail "Install recovery lock is in use at $reclaim_lock."
        reclaim_owned=1

        # Another process may have replaced the original lock before this gate.
        if [ -d "$install_lock" ] && [ ! -L "$install_lock" ]; then
            require_stale_install_lock
            mv "$install_lock" "$reclaim_lock/stale" ||
                fail "Cannot replace stale install lock at $install_lock."
            rm -rf "$reclaim_lock/stale" ||
                fail "Cannot clean stale install lock at $reclaim_lock."
        fi
        create_lock_directory "$install_lock" ||
            fail "Install lock is in use at $install_lock."
    fi
    lock_owned=1
    printf '%s\n' "$$" > "$install_lock/pid" ||
        fail "Cannot write the owner of $install_lock."
    if [ "$reclaim_owned" = 1 ]; then
        rmdir "$reclaim_lock" || fail "Cannot release $reclaim_lock."
        reclaim_owned=0
    fi
}

# Ownership ends first. A signal in between must not remove a later owner's lock.
release_install_lock() {
    [ "$lock_owned" = 1 ] || return 0
    lock_owned=0
    rm -f "$install_lock/pid" || :
    rmdir "$install_lock" || warn "Cannot release $install_lock."
}

cleanup_on_exit() {
    # A non-interactive shell starts background jobs with SIGINT ignored, so
    # Ctrl-C does not stop curl. End it before its directory is removed. The
    # next preparation deletes what an unfinished cleanup leaves behind.
    for child in $curl_pid $cleaner_pid; do
        kill "$child" 2>/dev/null || :
        wait "$child" 2>/dev/null || :
    done
    curl_pid=
    cleaner_pid=
    if [ "$cursor_hidden" = 1 ]; then
        printf '\r\033[K\033[?25h' >&2 || :
        cursor_hidden=0
    fi
    if [ -n "$launcher_temp" ]; then rm -f "$launcher_temp" || :; fi
    if [ -n "$current_temp" ]; then rm -f "$current_temp" || :; fi
    release_install_lock
    if [ "$reclaim_owned" = 1 ]; then
        rmdir "$reclaim_lock" || warn "Cannot release $reclaim_lock."
    fi
    # It may hold thousands of files, and only this process uses it.
    if [ -n "$work_dir" ]; then rm -rf "$work_dir" || :; fi
}

# Each run works in its own directory, named after its process. The next run
# removes what a killed one left behind, and nothing with another kind of name.
create_work_dir() {
    for leftover in "$install_dir"/.work-* "$install_dir".prepare-*; do
        [ -d "$leftover" ] && [ ! -L "$leftover" ] || continue
        owner=${leftover##*.}
        owner=${owner#*-}
        case "${owner#*-}" in *[!0-9A-Za-z]*) continue ;; ????????) ;; *) continue ;; esac
        if process_is_gone "${owner%%-*}"; then rm -rf "$leftover" 2>/dev/null || :; fi
    done
    work_dir=$(mktemp -d "$1-$$-XXXXXXXX") ||
        fail "Cannot create a temporary directory at $1."
}

# Arguments: URL, file, variable that selects another server, and "bar" to show
# progress. curl runs in the background, so a signal ends a stalled download at
# once. ls reads the size without reading the file, unlike busybox wc -c.
download() {
    headers="$work_dir/headers"
    curl_errors="$work_dir/curl-errors"
    curl -fsSL --connect-timeout 15 --speed-limit 1024 --speed-time 60 \
        -D "$headers" -o "$2" "$1" 2>"$curl_errors" &
    curl_pid=$!
    if [ "${4:-}" = bar ] && [ "$draw_progress_bar" = 1 ]; then
        poll=1
        if sleep 0.1 2>/dev/null; then poll=0.1; fi
        terminal_columns
        printf '\033[?25l' >&2
        cursor_hidden=1
        while kill -0 "$curl_pid" 2>/dev/null; do
            draw_progress "$(file_bytes "$2")" "$(content_length "$headers")"
            sleep "$poll"
        done
        printf '\r\033[K\033[?25h' >&2
        cursor_hidden=0
    fi
    curl_status=0
    wait "$curl_pid" || curl_status=$?
    curl_pid=
    if [ "$curl_status" != 0 ]; then
        cat "$curl_errors" >&2 || :
        fail "Download failed: $1. Check your proxy or set $3."
    fi
}

file_sha256() (
    if command -v sha256sum >/dev/null 2>&1; then
        result=$(sha256sum < "$1") || exit 1
    elif command -v shasum >/dev/null 2>&1; then
        result=$(shasum -a 256 < "$1") || exit 1
    else
        warn "A SHA-256 utility (sha256sum or shasum) is required."
        exit 1
    fi
    printf '%s\n' "${result%% *}"
)

# Prints the digest listed for a file. The list must name it exactly once.
listed_sha256() {
    awk -v name="$1" '
        { sub(/\r$/, "") }
        $2 == name || $2 == "*" name { digest = $1; count++ }
        END { if (count != 1 || length(digest) != 64) exit 1; print digest }
    ' < "$2"
}

verify_download() {
    expected=$(listed_sha256 "$1" "$2") && actual=$(file_sha256 "$work_dir/$1") &&
        [ "$actual" = "$expected" ] ||
        fail "SHA-256 verification failed for $1."
    printf '      %s  %s MB  verified\n' "$3" "$(megabytes "$(file_bytes "$work_dir/$1")")"
}

node_works() {
    installed_node=$("$1/bin/node" --version) && [ "$installed_node" = "v$NODE_VERSION" ]
}

# Moves a verified directory into place and sets a damaged one there aside.
publish_directory() {
    [ "$1" != "$2" ] || fail "$2 changed in the meantime. Retry."
    if [ -e "$2" ] || [ -L "$2" ]; then
        retire_directory "$2" || fail "Cannot replace the damaged directory at $2."
    fi
    mv "$1" "$2" || fail "Cannot move the new files to $2."
}

# Sets ready_node to the installed Node or to a verified copy in the work
# directory. A damaged Node is replaced only if the active release uses another.
stage_node() {
    ready_node=$node_dir
    if [ -e "$node_dir" ]; then
        if node_works "$node_dir"; then
            stage 2 "Node.js $NODE_VERSION is already present"
            return 0
        fi
        [ "$(cat "$releases_dir/$previous/node-version" 2>/dev/null)" != "$NODE_VERSION" ] ||
            fail "Node.js $NODE_VERSION could not run at $node_dir. Check whether this system supports it."
    fi
    stage 2 "Downloading Node.js $NODE_VERSION for $os-$arch"
    node_archive="node-v$NODE_VERSION-$os-$arch.tar.gz"
    if command -v xz >/dev/null 2>&1; then node_archive="${node_archive%.gz}.xz"; fi
    node_url="${OHBABY_NODE_MIRROR:-https://nodejs.org/dist}"
    node_url="${node_url%/}/v$NODE_VERSION"
    download "$node_url/$node_archive" "$work_dir/$node_archive" OHBABY_NODE_MIRROR bar
    download "$node_url/SHASUMS256.txt" "$work_dir/SHASUMS256.txt" OHBABY_NODE_MIRROR
    verify_download "$node_archive" "$work_dir/SHASUMS256.txt" "Node.js $NODE_VERSION"
    ready_node="$work_dir/node"
    mkdir "$ready_node"
    tar -xf "$work_dir/$node_archive" -C "$ready_node" --strip-components=1 ||
        fail "Cannot extract $node_archive."
    node_works "$ready_node" ||
        fail "Node.js $NODE_VERSION could not run on this system. Check whether it is supported."
}

# Another run may have changed the target since stage_node looked at it.
publish_node() {
    if [ ! -e "$node_dir" ] || ! node_works "$node_dir"; then
        publish_directory "$ready_node" "$node_dir"
    fi
    ready_node=$node_dir
}

run_private_npm() (
    cd "$install_dir"
    PATH="$node_dir/bin:$PATH" "$node_dir/bin/node" "$node_dir/lib/node_modules/npm/bin/npm-cli.js" "$@"
)

release_works() (
    rel_dir=$1
    rel_node_version=$(cat "$rel_dir/node-version" 2>/dev/null) || exit 1
    version_is_safe "$rel_node_version" || exit 1
    rel_node="$runtime_dir/node-v$rel_node_version"
    if [ "$rel_node_version" = "$NODE_VERSION" ]; then rel_node=$ready_node; fi
    rel_output=$("$rel_node/bin/node" "$rel_dir/node_modules/ohbaby-cli/dist/bin.js" --version) && [ "$rel_output" = "$version" ]
)

# Prebuilt packages start with 0.1.28. Older versions, including its
# prereleases, and other platforms install from npm.
has_package() {
    case "$os-$arch" in darwin-arm64|linux-x64|linux-arm64) ;; *) return 1 ;; esac
    printf '%s\n' "$version" | awk -F '[.-]' '{
        exit !($1 > 0 || $2 > 1 || ($2 == 1 && ($3 > 28 || ($3 == 28 && NF == 3))))
    }'
}

# A failure here never falls back to npm.
fetch_package() {
    stage 3 "Downloading ohbaby $version for $os-$arch"
    # The native modules only load in a Node.js of the same architecture.
    [ "$("$ready_node/bin/node" -p process.arch)" = "$arch" ] ||
        fail "The private Node.js at $ready_node does not match $os-$arch."
    package="ohbaby-cli-$version-$os-$arch.tar.gz"
    package_url="${OHBABY_RELEASE_BASE_URL:-https://github.com/diverHansun/ohbaby-agent/releases/download}"
    package_url="${package_url%/}/v$version"
    package_sums=${OHBABY_RELEASE_SUMS:-}
    if [ -z "$package_sums" ]; then
        package_sums="$work_dir/SHA256SUMS"
        download "$package_url/SHA256SUMS" "$package_sums" OHBABY_RELEASE_BASE_URL
    fi
    listed_sha256 "$package" "$package_sums" >/dev/null ||
        fail "SHA256SUMS of ohbaby $version does not list $package exactly once."
    download "$package_url/$package" "$work_dir/$package" OHBABY_RELEASE_BASE_URL bar
    verify_download "$package" "$package_sums" "ohbaby $version"
    # As root, tar would otherwise keep the owner recorded by the build machine.
    tar -xf "$work_dir/$package" -C "$ready_release" --no-same-owner ||
        fail "Cannot extract $package."
}

# Sets ready_release like stage_node. The active release is never replaced.
stage_release() {
    release="$releases_dir/$version"
    ready_release=$release
    if release_works "$release"; then
        stage 3 "ohbaby $version is already installed"
        return 0
    fi
    [ "$version" != "$previous" ] ||
        fail "Existing release at $release did not pass the version check. Repair that directory before retrying."
    ready_release="$work_dir/release"
    mkdir "$ready_release"
    if has_package; then
        fetch_package
    else
        stage 3 "Installing ohbaby $version"
        run_private_npm install --prefix "$ready_release" --global=false --ignore-scripts --omit=dev \
            --include=optional --no-audit --no-fund "ohbaby-cli@$version" ||
            fail "Could not install ohbaby-cli@$version."
    fi
    printf '%s\n' "$NODE_VERSION" > "$ready_release/node-version"
    release_works "$ready_release" || fail "The installed ohbaby-cli@$version did not pass the version check."
}

publish_release() {
    release_works "$release" || publish_directory "$ready_release" "$release"
}

# npm uses a direct symlink to dist/bin.js. Resolve its directory so nvm and
# Homebrew prefixes are taken from the package that owns the visible command.
npm_prefix_for() (
    candidate=$1
    [ -L "$candidate" ] || exit 1
    target=$(readlink "$candidate") || exit 1
    case "$target" in /*) ;; *) target="$(dirname "$candidate")/$target" ;; esac
    target_dir=$(CDPATH='' cd -P "$(dirname "$target")" 2>/dev/null && pwd -P) || exit 1
    [ -f "$target_dir/$(basename "$target")" ] || exit 1
    case "$target_dir/$(basename "$target")" in
        */lib/node_modules/ohbaby-cli/dist/bin.js)
            printf '%s\n' "${target_dir%/lib/node_modules/ohbaby-cli/dist}" ;;
        *) exit 1 ;;
    esac
)

launcher_marker() {
    [ -f "$launcher" ] && [ ! -L "$launcher" ] &&
        sed -n '2p' "$launcher" | LC_ALL=C grep -Eq '^# ohbaby-launcher [0-9]+$'
}

prepare_launcher() {
    # Octal escapes keep the launcher ASCII even for a Unicode install path.
    launcher_path_bytes=$(printf '%s' "$install_dir" | LC_ALL=C od -An -v -t o1 |
        awk '{for (i = 1; i <= NF; i++) printf "\\0%s", $i}')
    launcher_assignment="OHBABY_INSTALL_DIR=\$(printf '%b' '$launcher_path_bytes')"
    if launcher_marker &&
        [ "$(sed -n '2p' "$launcher")" = '# ohbaby-launcher 1' ] &&
        [ "$(sed -n '3p' "$launcher")" = "$launcher_assignment" ]; then
        return
    fi
    if [ -e "$launcher" ] || [ -L "$launcher" ]; then
        launcher_marker || npm_prefix_for "$launcher" >/dev/null ||
            fail "Cannot replace the existing command at $launcher."
    fi
    mkdir -p "$launcher_dir"
    launcher_temp=$(mktemp "$launcher_dir/.ohbaby-XXXXXXXX")
    {
        printf '#!/bin/sh\n# ohbaby-launcher 1\n%s\n' "$launcher_assignment"
        cat <<'LAUNCHER'
export OHBABY_INSTALL_DIR
v=$(cat "$OHBABY_INSTALL_DIR/current") || exit 1
r="$OHBABY_INSTALL_DIR/releases/$v"
nn=$(cat "$r/node-version") || exit 1
d="$OHBABY_INSTALL_DIR/runtime/node-v$nn"
PATH="$PATH:$d/bin"
export PATH
exec "$d/bin/node" "$r/node_modules/ohbaby-cli/dist/bin.js" "$@"
LAUNCHER
    } > "$launcher_temp" || fail "Cannot prepare the launcher at $launcher."
    chmod 755 "$launcher_temp" || fail "Cannot make the launcher executable at $launcher."
}

publish_launcher() {
    if [ -n "$launcher_temp" ]; then
        mv -f "$launcher_temp" "$launcher" || return 1
        launcher_temp=
    fi
}

append_path_block() (
    rc_file=$1
    path_line=$2
    if [ -e "$rc_file" ] || [ -L "$rc_file" ]; then
        [ -f "$rc_file" ] && [ -r "$rc_file" ] || exit 1
        if grep -Fqx "$path_begin" "$rc_file"; then
            grep -Fqx "$path_end" "$rc_file"
            exit
        fi
    fi
    separator=
    if [ -s "$rc_file" ]; then separator='\n'; fi
    printf '%b%s\n%s\n%s\n' "$separator" "$path_begin" "$path_line" "$path_end" >> "$rc_file"
)

# Sets path_note for the summary instead of printing.
configure_path() {
    path_note="Not changed. Add $(home_path "$launcher_dir") to PATH, or run the launcher directly."
    if [ "${OHBABY_NO_MODIFY_PATH:-}" = 1 ]; then return 0; fi
    case ":$PATH:" in
        *":$launcher_dir:"*|*":$launcher_dir/:"*)
            path_note="$(home_path "$launcher_dir") is already in PATH."
            return 0 ;;
    esac
    path_begin='# >>> ohbaby installer >>>'
    path_end='# <<< ohbaby installer <<<'
    # shellcheck disable=SC2016
    path_command='export PATH="$HOME/.local/bin:$PATH"'
    case "${shell_name##*/}" in
        zsh)
            append_path_block "$HOME/.zshrc" "$path_command" || return 1
            path_files='~/.zshrc' ;;
        bash)
            append_path_block "$HOME/.bashrc" "$path_command" || return 1
            path_files='~/.bashrc'
            if [ "$os" = darwin ]; then
                append_path_block "$HOME/.bash_profile" "$path_command" || return 1
                path_files='~/.bashrc and ~/.bash_profile'
            fi ;;
        fish)
            mkdir -p "$HOME/.config/fish/conf.d" || return 1
            # shellcheck disable=SC2016
            append_path_block "$HOME/.config/fish/conf.d/ohbaby.fish" \
                'contains -- "$HOME/.local/bin" $PATH; or set -gx PATH "$HOME/.local/bin" $PATH' || return 1
            # shellcheck disable=SC2016
            path_command='set -gx PATH "$HOME/.local/bin" $PATH'
            path_files='~/.config/fish/conf.d/ohbaby.fish' ;;
        *) return 0 ;;
    esac
    path_note="Added to $path_files. For this terminal, run: $path_command"
}

retire_directory() (
    trash="$(dirname "$1")/.trash-$(basename "$1")-$$"
    if [ -e "$trash" ] || [ -L "$trash" ] || ! mv "$1" "$trash"; then
        warn "Could not rename $1 for cleanup. It can be removed later."
        exit 1
    fi
)

empty_trash() {
    for trash in "$releases_dir"/.trash-* "$runtime_dir"/.trash-*; do
        if [ -e "$trash" ] || [ -L "$trash" ]; then
            rm -rf "$trash" || warn "Could not remove $trash. It can be removed later."
        fi
    done
}

# Starts rm itself, so that cleanup_on_exit can stop it.
empty_trash_in_background() {
    set --
    for trash in "$releases_dir"/.trash-* "$runtime_dir"/.trash-*; do
        if [ -e "$trash" ] || [ -L "$trash" ]; then set -- "$@" "$trash"; fi
    done
    [ "$#" -gt 0 ] || return 0
    rm -rf "$@" >/dev/null 2>&1 &
    cleaner_pid=$!
}

# Prints the releases a preparation keeps besides the active one and the target.
# No record names the previous version. Only two kinds are certain not to be it:
# those below the highest version under the active one, and higher versions
# prepared after the last switch, which never were active.
releases_to_keep() (
    for candidate in "$releases_dir"/*; do
        version_is_safe "${candidate##*/}" || continue
        # A second field marks a release that is newer than the pointer.
        printf '%s %s\n' "${candidate##*/}" \
            "$(find "$candidate/node-version" -newer "$install_dir/current" 2>/dev/null)"
    done | awk -v active="$previous" '
        # Prereleases of one version share a rank, so none of them is removed.
        function rank(text, part) {
            split(text, part, /[.-]/)
            return sprintf("%09d%09d%09d%d", part[1], part[2], part[3], (text !~ /-/))
        }
        { ranks[$1] = rank($1); recent[$1] = (NF > 1) }
        ranks[$1] < rank(active) && ranks[$1] > below { below = ranks[$1] }
        END {
            for (name in ranks) {
                if (ranks[name] < below) continue
                if (ranks[name] > rank(active) && recent[name]) continue
                printf "%s ", name
            }
        }
    '
)

# process_list is empty unless services may keep running during the cleanup.
# The part of the path that is checked is ASCII, whatever ps does to the rest.
in_use() {
    case "$process_list" in *"/$1/"*) return 0 ;; *) return 1 ;; esac
}

# Keeps the target, the version active before this run and any in kept_versions.
retire_old_installations() {
    for old_release in "$releases_dir"/*; do
        [ -d "$old_release" ] || continue
        old_version=${old_release##*/}
        version_is_safe "${old_version%.partial}" || continue
        case " $version $previous $kept_versions " in *" $old_version "*) continue ;; esac
        in_use "releases/$old_version" || retire_directory "$old_release" || :
    done

    # Every release that is still there needs its Node.
    kept_runtimes=" $NODE_VERSION"
    for kept_release in "$releases_dir"/*; do
        version_is_safe "${kept_release##*/}" || continue
        kept_runtime=$(cat "$kept_release/node-version" 2>/dev/null) || return 0
        version_is_safe "$kept_runtime" || return 0
        kept_runtimes="$kept_runtimes $kept_runtime"
    done
    for old_node in "$runtime_dir"/node-v*; do
        [ -d "$old_node" ] || continue
        old_runtime=${old_node##*/node-v}
        version_is_safe "$old_runtime" || continue
        case "$kept_runtimes " in *" $old_runtime "*) continue ;; esac
        in_use "runtime/node-v$old_runtime" || retire_directory "$old_node" || :
    done
}

offer_npm_removal() {
    [ -n "$npm_prefix" ] || return 0
    answer=
    if [ "${OHBABY_NON_INTERACTIVE:-}" != 1 ] && ( : </dev/tty ) 2>/dev/null; then
        printf 'Remove the npm installation at %s? [y/N] ' "$npm_prefix" >/dev/tty
        IFS= read -r answer </dev/tty || :
    fi
    case "$answer" in
        y|Y|yes|YES)
            check_daemon "$version" "$previous" || { warn "The optional npm uninstall was skipped."; return 1; }
            npm="$npm_prefix/bin/npm"
            if [ ! -x "$npm" ]; then npm=npm; fi
            PATH="$npm_prefix/bin:$PATH" "$npm" uninstall -g --prefix "$npm_prefix" ohbaby-cli || return 1
            prepare_launcher
            publish_launcher || return 1
            ;;
        *)
            visible=$(command -v ohbaby || :)
            printf 'Kept the npm installation at %s. In the current PATH, ohbaby resolves to %s.\n' \
                "$npm_prefix" "${visible:-no command}"
            ;;
    esac
}

# The command that runs now in this shell decides the Start row. PATH entries
# written with a trailing slash make command -v return ".../bin//ohbaby".
start_command() {
    visible=$(command -v ohbaby || :)
    visible_dir=
    if [ -n "$visible" ]; then visible_dir=$(normalize_directory "$(dirname "$visible")" || :); fi
    launcher_home=$(normalize_directory "$launcher_dir" || :)
    if [ -n "$visible_dir" ] && [ "$visible_dir" = "$launcher_home" ]; then
        printf 'ohbaby\n'
    else
        home_path "$launcher"
    fi
}

finish_install() {
    status=0
    if ! configure_path; then
        path_note="Not changed. Add $(home_path "$launcher_dir") to PATH, or run the launcher directly."
        warn "ohbaby $version is active, but PATH setup failed. Fix your shell configuration and rerun the installer."
        status=1
    fi
    if [ "$previous" != "$version" ]; then retire_old_installations; fi
    empty_trash
    if ! offer_npm_removal; then
        warn "ohbaby $version is active, but the optional npm uninstall did not complete."
        status=1
    fi
    if [ -z "$previous" ]; then
        headline="Installed ohbaby $version."
    elif [ "$previous" != "$version" ]; then
        headline="Updated ohbaby from $previous to $version."
    else
        headline="ohbaby $version is already installed."
    fi
    printf '\n%s\n' "$headline"
    printf '  Launcher  %s\n' "$(home_path "$launcher")"
    printf '  PATH      %s\n' "$path_note"
    printf '  Start     %s\n' "$(start_command)"
    if [ "$os" = linux ]; then
        printf 'For non-login SSH commands without the updated PATH, use the launcher path directly.\n'
    fi
    return "$status"
}

# Resolves the directories and arms the cleanup. The parent must exist.
open_install_dir() {
    install_parent=$(CDPATH='' cd -P "$(dirname "$install_dir")" && pwd -P)
    install_dir="${install_parent%/}/$(basename "$install_dir")"
    if [ -d "$install_dir" ]; then
        install_dir=$(CDPATH='' cd -P "$install_dir" && pwd -P)
    fi
    user_home=$(CDPATH='' cd -P "$HOME" && pwd -P)
    if [ -d "$ohbaby_home" ]; then
        ohbaby_home=$(CDPATH='' cd -P "$ohbaby_home" && pwd -P)
    fi
    case "$install_dir" in /|"$user_home") fail "Choose a separate installation directory." ;; esac
    case "$ohbaby_home/" in
        "$install_dir/"*) fail "Choose an installation directory that does not contain OHBABY_HOME." ;;
    esac
    runtime_dir="$install_dir/runtime"
    releases_dir="$install_dir/releases"
    node_dir="$runtime_dir/node-v$NODE_VERSION"
    install_lock="$install_dir.lock"
    reclaim_lock="$install_lock.reclaim"
    current_temp=
    work_dir=
    launcher_temp=
    lock_owned=0
    reclaim_owned=0
    curl_pid=
    cleaner_pid=
    cursor_hidden=0
    kept_versions=
    process_list=
    trap cleanup_on_exit 0
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
}

require_expected_current() {
    [ "$(cat "$install_dir/current" 2>/dev/null)" = "$previous" ] && [ -d "$releases_dir/$previous" ] ||
        fail "The installation at $install_dir is missing or no longer at ohbaby $previous."
}

# Adds a verified release next to the active one while ohbaby keeps running.
# Nothing here may write current, the launcher or PATH. The lock is held only to
# rename directories. An uninstall may run in between, so the work directory is
# outside the installation and the final step checks the installation again.
prepare_only() {
    version=${OHBABY_INSTALL_VERSION:-}
    previous=${OHBABY_EXPECTED_CURRENT:-}
    if ! version_is_safe "$version" || ! version_is_safe "$previous"; then
        fail "OHBABY_PREPARE_ONLY needs exact versions in OHBABY_INSTALL_VERSION and OHBABY_EXPECTED_CURRENT."
    fi
    [ "$version" != "$previous" ] || fail "ohbaby $version is already the active version."
    has_package || fail "There is no prebuilt package of ohbaby $version for $os-$arch."
    [ -d "$install_dir" ] || fail "There is no installation at $install_dir."
    open_install_dir

    # Refuse a busy or unsuitable installation before downloading anything.
    take_install_lock
    require_expected_current
    active_node=$(release_node "$previous") &&
        [ "$("$active_node" -p process.arch 2>/dev/null)" = "$arch" ] ||
        fail "The private Node.js of ohbaby $previous does not run or is not built for $os-$arch."
    if process_list=$(ps -A -ww -o args= 2>/dev/null); then
        kept_versions=$(releases_to_keep)
        retire_old_installations
    fi
    release_install_lock

    create_work_dir "$install_dir.prepare"
    empty_trash_in_background
    stage_node
    stage_release

    take_install_lock
    require_expected_current
    publish_node
    publish_release
    release_install_lock
    printf '\nPrepared ohbaby %s. The active version is still %s.\n' "$version" "$previous"
}

main() {
    set -eu
    umask 077
    NODE_VERSION=24.22.3
    case "${OHBABY_PREPARE_ONLY:-}" in
        ''|0) stage_count=4 ;;
        1) stage_count=3 ;;
        *) fail "OHBABY_PREPARE_ONLY must be 1 or unset." ;;
    esac
    ohbaby_home_arg=$(printf '%s\n' "${OHBABY_HOME:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    ohbaby_home=$(normalize_directory "${ohbaby_home_arg:-$HOME/.ohbaby}") ||
        fail "OHBABY_HOME must be an absolute directory path."
    install_dir=$(normalize_directory "${OHBABY_INSTALL_DIR:-$HOME/.ohbaby/install}") ||
        fail "OHBABY_INSTALL_DIR must be an absolute directory path."
    log_dir=${OHBABY_LOG_DIR:-$ohbaby_home/logs}
    shell_name=${SHELL:-}

    init_display
    stage 1 "Checking the current installation"
    select_platform
    [ "${OHBABY_INSTALL_ARCH:-$arch}" = "$arch" ] ||
        fail "OHBABY_INSTALL_ARCH is $OHBABY_INSTALL_ARCH, but this system uses $arch."
    if [ "${OHBABY_PREPARE_ONLY:-}" = 1 ]; then
        prepare_only
        exit 0
    fi
    daemon_records=$(daemon_snapshot) || exit 1
    check_daemon "$(cat "$install_dir/current" 2>/dev/null)" || exit 1
    requested=${OHBABY_INSTALL_VERSION:-latest}
    [ "$requested" = latest ] || version_is_safe "$requested" ||
        fail "OHBABY_INSTALL_VERSION must name a single version."

    launcher_dir="$HOME/.local/bin"
    launcher="$launcher_dir/ohbaby"
    existing=$(command -v ohbaby || :)
    npm_prefix=$(npm_prefix_for "$existing" || :)
    mkdir -p "$(dirname "$install_dir")"
    open_install_dir
    take_install_lock

    previous=
    if [ -e "$install_dir/current" ] || [ -L "$install_dir/current" ]; then
        if ! previous=$(cat "$install_dir/current") || ! version_is_safe "$previous"; then
            fail "Invalid current version pointer at $install_dir/current."
        fi
    fi
    mkdir -p "$runtime_dir" "$releases_dir"
    create_work_dir "$install_dir/.work"
    stage_node
    publish_node
    version=$requested
    if [ "$requested" = latest ] || ! has_package; then
        if ! version=$(run_private_npm view "ohbaby-cli@$requested" version --json=false --color=false) || ! version_is_safe "$version"; then
            fail "The npm registry did not return ohbaby-cli@$requested. A mirror may not have synced the version yet. Retry later."
        fi
    fi
    stage_release
    publish_release
    stage 4 "Activating ohbaby $version"
    prepare_launcher

    if [ "$previous" != "$version" ]; then
        current_temp=$(mktemp "$install_dir/current.tmp.XXXXXXXX")
        printf '%s\n' "$version" > "$current_temp"
        check_daemon "$version" "$previous" || exit 1
        review_daemon_records
        mv -f "$current_temp" "$install_dir/current" ||
            fail "Could not activate ohbaby $version."
        current_temp=
    fi
    # Keep the old launcher usable until the target directory has a current version.
    publish_launcher ||
        fail "ohbaby $version is active at $install_dir, but the launcher could not be published. Rerun the installer."
    finish_install
}

main
