#!/usr/bin/env bash
#
# Start the synthetic Usage daemon in the background, if it is not already up.
#
# The daemon is a loop, not a service: it fires seven minutes into each Sync
# Slot (00:07, 06:07, 12:07, 18:07 UTC), ramps volume on its schedule and reads
# the board between Syncs. This script exists so restarting it after a change is
# one command and cannot leave two of them running, which would be two Collectors
# for one Device.
#
#   ./scripts/synthetic/start-daemon.sh              start if absent
#   ./scripts/synthetic/start-daemon.sh --restart    stop, then start
#   ./scripts/synthetic/start-daemon.sh --status     report, change nothing
#
# Flags after the mode are passed through to the daemon, e.g.
#   ./scripts/synthetic/start-daemon.sh --restart --jitter=0.12
#
# Survives the terminal, not the machine. A systemd user unit or an @reboot cron
# entry is the durable version of this file.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="${TBM_DAEMON_LOG:-/tmp/daemon.log}"
PATTERN="synthetic.ts daemon"

mode="start"
args=()
for arg in "$@"; do
  case "$arg" in
    --restart|-r) mode="restart" ;;
    --status|-s) mode="status" ;;
    *) args+=("$arg") ;;
  esac
done

# Match on the pattern rather than the command line, and exclude this script's
# own shell so `pgrep` never finds the thing that is looking for it.
running() {
  pgrep -f "[s]ynthetic.ts daemon" | while read -r pid; do
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$PPID" ] && continue
    echo "$pid"
  done
}

case "$mode" in
  status)
    pids="$(running || true)"
    if [ -n "$pids" ]; then
      echo "running: $(echo "$pids" | tr '\n' ' ')"
    else
      echo "not running"
    fi
    exit 0
    ;;
esac

pids="$(running || true)"
if [ -n "$pids" ]; then
  if [ "$mode" = "start" ]; then
    echo "already running: $(echo "$pids" | tr '\n' ' ')"
    exit 0
  fi
  echo "stopping: $(echo "$pids" | tr '\n' ' ')"
  kill $pids 2>/dev/null || true
  for _ in $(seq 1 20); do
    sleep 0.5
    running || true
    [ -z "$(running || true)" ] && break
  done
  left="$(running || true)"
  if [ -n "$left" ]; then
    echo "still up, killing: $left"
    kill -9 $left 2>/dev/null || true
    sleep 1
  fi
fi

cd "$HERE"
# setsid: its own session, so a closed terminal does not take the daemon with it.
setsid nohup node --import ./resolve-hooks.mjs ./synthetic.ts daemon ${args+"${args[@]}"} >>"$LOG" 2>&1 &
sleep 3

pids="$(running || true)"
if [ -n "$pids" ]; then
  echo "started: $pids"
  echo "log: $LOG"
  tail -n 6 "$LOG" 2>/dev/null || true
else
  echo "failed to start. Last lines of $LOG:" >&2
  tail -n 20 "$LOG" >&2 || true
  exit 1
fi