#!/usr/bin/env bash
# Runs Quay in dev mode on a Linux test machine over SSH, without commits.
#
#   scripts/linux-remote.sh sync [dir]   copy the tree (default: repo root) across
#   scripts/linux-remote.sh dev  [dir]   sync, then (re)start `tauri dev` on the
#                                        machine's own display, logging remotely
#   scripts/linux-remote.sh stop         stop the remote dev app and start the
#                                        installed Quay again
#   scripts/linux-remote.sh log  [n]     show the last n lines of the remote log
#   scripts/linux-remote.sh run  <cmd>   run a command in the remote tree
#
# `dev` quits the installed Quay (/usr/bin/quay-app) first: both share the
# same data, keychain entries and tray. While `dev` runs, rerun `sync`: Vite reloads the interface and tauri dev
# rebuilds Rust changes. Needs an SSH host alias (default `quay-linux`) with
# Rust (~/.cargo) and Node 24 (~/.local/quay-node) installed for the user.
set -euo pipefail

HOST="${QUAY_LINUX_HOST:-quay-linux}"
REMOTE_DIR="${QUAY_LINUX_DIR:-quay-dev}"
# Keep memory use reasonable on a laptop that's also in use.
JOBS="${QUAY_LINUX_JOBS:-6}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

remote_env='export PATH="$HOME/.local/quay-node/bin:$HOME/.cargo/bin:$PATH"
export DISPLAY="${DISPLAY:-:0}" XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export CARGO_BUILD_JOBS='"$JOBS"' CARGO_TERM_COLOR=never'

# The remote login shell may not be bash; run everything through bash.
rsh() { ssh "$HOST" bash -s <<<"$1"; }

sync_tree() {
  local src="${1:-$ROOT}"
  src="$(cd "$src" && pwd)"
  rsync -az --delete \
    --exclude '/target/' --exclude 'node_modules/' --exclude '/dist/' \
    --exclude '/.worktrees/' --exclude '/.git/' --exclude '.DS_Store' \
    --exclude '/docs/plan.md' --exclude '/docs/acceptance/' \
    --exclude '/src-tauri/gen/schemas/' --exclude '*.log' --exclude '*.db*' \
    "$src/" "$HOST:$REMOTE_DIR/"
  # Install packages when the lockfile changed since the last install.
  rsh "$remote_env
cd $REMOTE_DIR
sum=\$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -d node_modules ] || [ \"\$(cat .lock-sum 2>/dev/null)\" != \"\$sum\" ]; then
  npm ci --no-audit --no-fund >/dev/null && echo \"\$sum\" > .lock-sum && echo 'npm ci done'
fi"
  echo "synced $src to $HOST:$REMOTE_DIR"
}

stop_dev() {
  rsh "pkill -f '$REMOTE_DIR/target/debug/quay-app' 2>/dev/null; pkill -f 'tauri dev' 2>/dev/null; pkill -f 'vite.*1420' 2>/dev/null; true"
}

# Only the installed app: its executable is /usr/bin/quay-app.
stop_installed() {
  rsh 'for p in $(pgrep -x quay-app); do [ "$(readlink /proc/$p/exe)" = /usr/bin/quay-app ] && kill $p; done; true'
}

start_installed() {
  rsh "$remote_env
if [ -x /usr/bin/quay-app ] && ! pgrep -x quay-app >/dev/null; then nohup setsid /usr/bin/quay-app >/dev/null 2>&1 < /dev/null & echo 'installed Quay started'; fi"
}

case "${1:-}" in
  sync) sync_tree "${2:-}" ;;
  dev)
    sync_tree "${2:-}"
    stop_dev
    stop_installed
    rsh "$remote_env
cd $REMOTE_DIR
nohup setsid npm run tauri dev > tauri.log 2>&1 < /dev/null &
echo 'tauri dev started; log: ~/$REMOTE_DIR/tauri.log'"
    ;;
  stop) stop_dev; sleep 1; start_installed; echo stopped ;;
  log) rsh "tail -n ${2:-40} $REMOTE_DIR/tauri.log" ;;
  run)
    shift
    rsh "$remote_env
cd $REMOTE_DIR
$*"
    ;;
  *) sed -n '2,17p' "$0"; exit 1 ;;
esac
