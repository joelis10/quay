#!/usr/bin/env bash
# Runs Quay in dev mode on a Linux test machine over SSH, without commits.
#
#   scripts/linux-remote.sh sync [dir]   copy the tree (default: repo root) across
#   scripts/linux-remote.sh dev  [dir]   sync, then (re)start `tauri dev` on the
#                                        machine's own display, logging remotely
#   scripts/linux-remote.sh stop         stop the remote dev app and start the
#                                        installed Quay again
#   scripts/linux-remote.sh log  [n]     show the last n lines of the remote log
#   scripts/linux-remote.sh run  <cmd>   run a command in the remote tree (capped)
#   scripts/linux-remote.sh health       free memory, swap, load, dev status
#
# `dev` quits the installed Quay (/usr/bin/quay-app) first: both share the
# same data, keychain entries and tray. While `dev` runs, rerun `sync`: Vite reloads the interface and tauri dev
# rebuilds Rust changes. Needs an SSH host alias (default `quay-linux`) with
# Rust (~/.cargo) and Node 24 (~/.local/quay-node) installed for the user.
set -euo pipefail

HOST="${QUAY_LINUX_HOST:-quay-linux}"
REMOTE_DIR="${QUAY_LINUX_DIR:-quay-dev}"
# The laptop is in use: every remote job runs in a capped systemd scope, and
# nothing starts when the machine is already short of memory or busy.
JOBS="${QUAY_LINUX_JOBS:-6}"
MEM_MAX="${QUAY_LINUX_MEM_MAX:-3G}"
CPU_QUOTA="${QUAY_LINUX_CPU:-600%}"
MIN_FREE_MB="${QUAY_LINUX_MIN_FREE_MB:-2048}"   # refuse to start below this
STOP_FREE_MB="${QUAY_LINUX_STOP_FREE_MB:-1024}" # watchdog stops dev below this
MAX_LOAD="${QUAY_LINUX_MAX_LOAD:-12}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

remote_env='export PATH="$HOME/.local/quay-node/bin:$HOME/.cargo/bin:$PATH"
export DISPLAY="${DISPLAY:-:0}" XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=/run/user/$(id -u)/bus}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export CARGO_BUILD_JOBS='"$JOBS"' CARGO_TERM_COLOR=never
mkdir -p "$HOME/.local/share/quay-dev"'

# Runs the rest of the line inside a capped scope at low priority.
# One capped job at a time across all trees: later jobs wait (up to 20 min).
capped="flock -w 1200 \$HOME/.local/share/quay-dev/remote.lock systemd-run --user --scope -q -p MemoryMax=$MEM_MAX -p MemorySwapMax=512M -p CPUQuota=$CPU_QUOTA nice -n 10"

# Fails (exit 3) when free memory or load says the laptop is too busy.
guard='free_mb=$(( $(grep MemAvailable /proc/meminfo | tr -s " " | cut -d" " -f2) / 1024 ))
load=$(cut -d" " -f1 /proc/loadavg)
if [ "$free_mb" -lt '"$MIN_FREE_MB"' ] || awk "BEGIN{exit !($load > '"$MAX_LOAD"')}"; then
  echo "linux machine too busy (free ${free_mb} MB, load ${load}); not starting" >&2; exit 3
fi'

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
$guard
cd $REMOTE_DIR
sum=\$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -d node_modules ] || [ \"\$(cat .lock-sum 2>/dev/null)\" != \"\$sum\" ]; then
  $capped npm ci --no-audit --no-fund >/dev/null && echo \"\$sum\" > .lock-sum && echo 'npm ci done'
fi"
  echo "synced $src to $HOST:$REMOTE_DIR"
}

stop_dev() {
  rsh "systemctl --user stop quay-dev.scope quay-dev-watchdog.service 2>/dev/null
pkill -f '$REMOTE_DIR/target/debug/quay-app' 2>/dev/null; pkill -f 'tauri dev' 2>/dev/null; pkill -f 'vite.*1420' 2>/dev/null; pkill -f '$REMOTE_DIR/node_modules/.bin/vite' 2>/dev/null; pkill -f '$REMOTE_DIR/node_modules/vite/' 2>/dev/null; true"
}

# Watchdog: while the dev scope runs, stop it and bring the installed app back
# when free memory falls too low. Sent as a file so no quoting is involved.
install_watchdog() {
  ssh "$HOST" 'mkdir -p ~/.local/share/quay-dev && cat > ~/.local/share/quay-dev/watchdog.sh && chmod +x ~/.local/share/quay-dev/watchdog.sh' <<'WATCH'
#!/usr/bin/env bash
# Waits up to 60 s for the dev scope, then checks free memory every 10 s
# while it runs. Exits when the scope ends. Args: stop-below-MB, log file.
stop_below=$1; log=$2; unit=${3:-quay-dev.scope}
for _ in $(seq 1 30); do systemctl --user is-active -q "$unit" && break; sleep 2; done
while systemctl --user is-active -q "$unit"; do
  free_mb=$(( $(awk '/MemAvailable/ {print $2}' /proc/meminfo) / 1024 ))
  if [ "$free_mb" -lt "$stop_below" ]; then
    echo "watchdog: free memory ${free_mb} MB, stopping dev" >> "$log"
    systemctl --user stop "$unit"
    if [ -z "$QUAY_WATCHDOG_DRY" ] && [ -x /usr/bin/quay-app ]; then
      setsid /usr/bin/quay-app >/dev/null 2>&1 < /dev/null &
    fi
    exit 0
  fi
  sleep 10
done
WATCH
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
    install_watchdog
    stop_installed
    rsh "$remote_env
$guard
cd $REMOTE_DIR
nohup setsid systemd-run --user --scope -q --unit=quay-dev -p MemoryMax=$MEM_MAX -p MemorySwapMax=512M -p CPUQuota=$CPU_QUOTA nice -n 10 npm run tauri dev > tauri.log 2>&1 < /dev/null &
systemctl --user reset-failed quay-dev-watchdog.service 2>/dev/null
systemd-run --user -q --unit=quay-dev-watchdog \$HOME/.local/share/quay-dev/watchdog.sh $STOP_FREE_MB \$HOME/$REMOTE_DIR/tauri.log
echo 'tauri dev started (capped); log: ~/$REMOTE_DIR/tauri.log'"
    ;;
  stop) stop_dev; sleep 1; start_installed; echo stopped ;;
  log) rsh "tail -n ${2:-40} $REMOTE_DIR/tauri.log" ;;
  install-watchdog) install_watchdog; echo "watchdog installed" ;;
  health) rsh "grep -E 'MemAvailable|SwapFree' /proc/meminfo; cat /proc/loadavg; systemctl --user is-active quay-dev.scope quay-dev-watchdog.service 2>/dev/null" ;;
  run)
    shift
    rsh "$remote_env
$guard
cd $REMOTE_DIR
$capped bash -c $(printf %q "$*")"
    ;;
  *) sed -n '2,18p' "$0"; exit 1 ;;
esac
