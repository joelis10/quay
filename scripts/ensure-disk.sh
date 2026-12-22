#!/bin/sh
# Run before any cargo build, test or clippy (and before `tauri dev`).
# If free space is below the minimum, prunes stale Cargo build variants in the
# main checkout and every worktree (keeping the 3 newest per package) and old
# incremental caches, then checks again. Exits 1 if there still isn't enough.
#
# Usage: scripts/ensure-disk.sh [minimum-GB]   (default 12)
set -eu

min_gb="${1:-12}"
root="$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)/.."
root="$(cd "$root" && pwd)"

free_gb() {
  df -k "$root" | awk 'NR==2 { printf "%d", $4 / 1048576 }'
}

prune() {
  for target in "$root/target" "$root"/.worktrees/*/target; do
    [ -d "$target" ] || continue
    for profile in "$target"/debug "$target"/release; do
      [ -d "$profile/build" ] || continue
      for pkg in "$profile"/build/*/; do
        # Newest first; everything after the third goes.
        ls -1dt "$pkg"*/ 2>/dev/null | tail -n +4 | while IFS= read -r dir; do
          rm -rf "$dir"
        done
      done
      if [ -d "$profile/incremental" ]; then
        find "$profile/incremental" -mindepth 1 -maxdepth 1 -type d -mmin +240 -exec rm -rf {} +
      fi
    done
  done
}

free="$(free_gb)"
if [ "$free" -ge "$min_gb" ]; then
  echo "disk: ${free} GB free"
  exit 0
fi

echo "disk: only ${free} GB free, pruning stale Cargo builds"
prune
free="$(free_gb)"
if [ "$free" -ge "$min_gb" ]; then
  echo "disk: ${free} GB free after pruning"
  exit 0
fi

echo "disk: still only ${free} GB free (need ${min_gb}). Not building." >&2
echo "Delete the target/ folder of a merged or finished worktree, then try again." >&2
exit 1
