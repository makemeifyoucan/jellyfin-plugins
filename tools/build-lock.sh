# The build lock (CLAUDE.md *The lock*): builds, test suites, live checks and timing measurements take turns through
# <the repository's git folder>/build.lock, shared by every worktree. Sourced by build.sh, tools/dev-check.sh,
# tools/live-server.sh and ServerControlInterface/tools/live-two-copies.sh, so a conversation can't take turns on
# another file by mistake (one kept an old /tmp lock, and its builds ran beside everyone else's unnoticed).
#
#   build_lock_path DIR           the lock's path for the repository DIR is in; nothing outside a git repository, or
#                                 when the lock file can't be opened.
#                                 JELLYFIN_PLUGINS_BUILD_LOCK names another file instead (tests: a lock of their own)
#   build_lock_held LOCK          true when this process or one it runs under holds LOCK: an outer
#                                 `flock -o LOCK bash -c '...'`, or a script that took it (taking it again would wait
#                                 for itself forever)
#   build_lock_take LOCK CMD...   when not held: says who holds it, if anyone, waits for it, then runs CMD under it
#                                 (exec); when held, returns, and the caller goes on
#   build_lock_enter DIR ARGS...  a script's first step: the whole script under the lock of the repository DIR is in
#                                 (run again through flock with ARGS, by its path as called); nothing outside git
#
# Linux only (flock(1) and /proc, as in the cloud environment): without flock, nothing is locked.

build_lock_path() {
    local git
    command -v flock >/dev/null || return 0
    if [ -n "${JELLYFIN_PLUGINS_BUILD_LOCK:-}" ]; then echo "$JELLYFIN_PLUGINS_BUILD_LOCK"; return 0; fi
    # Relative to DIR when git gives it so (git before 2.31 has no --path-format=absolute).
    git=$(cd "$1" && git=$(git rev-parse --git-common-dir 2>/dev/null) && cd "$git" && pwd -P) || return 0
    # A git folder this user can't write (a checkout mounted read-only, another user's): no lock, as without flock.
    if ! { : >> "$git/build.lock"; } 2>/dev/null; then
        echo "build lock: can't open $git/build.lock: running without it" >&2
        return 0
    fi
    echo "$git/build.lock"
}

# The lock's "major:minor:inode" as /proc/locks writes it (device numbers in hex, Linux's st_dev encoding).
build_lock_key() {
    local dev ino
    read -r dev ino < <(stat -c '%d %i' "$1") || return 1
    printf '%02x:%02x:%s' $(((dev >> 8) & 0xfff)) $(((dev & 0xff) | ((dev >> 12) & 0xfff00))) "$ino"
}

# The pids /proc/locks names as holding LOCK, one a line, for the waiting message: the process that took it (flock(1)
# itself, under `flock -o`).
build_lock_holders() {
    local key
    [ -e "$1" ] && key=$(build_lock_key "$1") || return 0
    awk -v key="$key" '$2 == "FLOCK" && $3 == "ADVISORY" && $6 == key { print $5 }' /proc/locks 2>/dev/null
}

# Held when this process or a parent holds it through a descriptor of its own: flock(1) under `flock -o`, or a shell
# that took it itself (`exec 9>LOCK; flock 9`), where /proc/locks names the flock(1) that took it, long gone. The file is
# matched by its path, not by /proc/locks' device and inode, which differ from stat's on btrfs subvolumes and overlayfs;
# the descriptor's fdinfo lists the lock only while it holds it (not once unlocked, or after a refused flock -n).
build_lock_held() {
    local pid=$BASHPID path fd
    flock -n -o "$1" true 2>/dev/null && return 1
    path=$(readlink -f "$1")
    # This process, then each parent up to init.
    while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
        for fd in "/proc/$pid/fd/"*; do
            [ "$(readlink "$fd" 2>/dev/null)" = "$path" ] && grep -q '^lock:.*FLOCK' "/proc/$pid/fdinfo/${fd##*/}" \
                2>/dev/null && return 0
        done
        pid=$(awk '/^PPid:/ { print $2 }' "/proc/$pid/status" 2>/dev/null) || return 1
    done
    return 1
}

build_lock_take() {
    local lock=$1 pid
    shift
    build_lock_held "$lock" && return 0
    if ! flock -n -o "$lock" true 2>/dev/null; then
        pid=$(build_lock_holders "$lock")
        [ -n "$pid" ] || echo "waiting for the build lock ($lock)" >&2
        for pid in $pid; do
            echo "waiting for the build lock ($lock), held by pid $pid in $(readlink "/proc/$pid/cwd" 2>/dev/null):" \
                "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" >&2
        done
    fi
    exec flock -o "$lock" "$@"
}

# Called with the script's own arguments, before it changes folder ($0 is the path it was called by).
build_lock_enter() {
    local lock
    lock=$(build_lock_path "$1")
    shift
    [ -z "$lock" ] || build_lock_take "$lock" "$BASH" "$0" "$@"
}
