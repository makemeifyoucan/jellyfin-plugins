#!/bin/bash
# Prints the build lock's path (CLAUDE.md *The lock*) for the repository this script is in, from any folder and under
# any CDPATH, as tools/build-lock.sh's build_lock_path works it out (a worktree's is the main checkout's):
#
#   flock -o "$(tools/lock-path.sh)" bash -c '...'
#
# Where build_lock_path names none (no flock, outside git, a lock file it can't open) it prints nothing and exits 1, so
# the flock -o around it fails rather than lock another file.
. "$(dirname -- "$0")/build-lock.sh"
lock=$(build_lock_path "$(dirname -- "$0")")
[ -n "$lock" ] || exit 1
echo "$lock"
