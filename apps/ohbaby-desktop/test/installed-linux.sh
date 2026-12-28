#!/usr/bin/env bash
set -euo pipefail

profile=$(mktemp -d)
export OHBABY_HOME="$profile/home"
export OHBABY_DB_PATH="$profile/ohbaby.db"
export OHBABY_LOG_DIR="$profile/logs"
export OHBABY_STORAGE_ROOT="$profile/storage"
state="$OHBABY_HOME/server/daemon-state.json"

# The startup window comes first. Only the main window is this wide.
main_window() {
  wmctrl -lG | awk 'tolower($0) ~ /ohbaby/ && $5 > 600 { print $1 }'
}

openbox &
ohbaby-desktop --user-data-dir="$profile/user" --ozone-platform=x11 &
desktop=$!
for _ in {1..60}; do
  kill -0 "$desktop"
  if test -f "$state" && window=$(main_window) && test -n "$window"; then
    port=$(node -p 'require(process.argv[1]).port' "$state")
    test "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/")" = 403
    wmctrl -i -c "$window"
    wait "$desktop"
    # The shared daemon retires after its last client releases the lease.
    for _ in {1..60}; do
      if test ! -f "$OHBABY_HOME/server/daemon.pid" &&
        test "$(node -p 'require(process.argv[1]).status' "$state")" = stopped; then
        exit 0
      fi
      sleep 0.25
    done
    echo "Desktop service did not retire" >&2
    exit 1
  fi
  sleep 1
done
echo "Desktop did not open" >&2
exit 1
