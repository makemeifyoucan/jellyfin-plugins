# The build lock (CLAUDE.md *The lock*): builds, test suites, live checks and timing measurements take turns through
# <the repository's git folder>/build.lock, shared by every worktree. Sourced by build.sh, tools/dev-check.sh and
# tools/live-server.sh, so a conversation can't take turns on another file by mistake (one kept an old /tmp lock, and
# its builds ran beside everyone else's unnoticed).
#
#   build_lock_path DIR           the lock's path for the repository DIR is in; nothing outside a git repository.
#                                 JELLYFIN_PLUGINS_BUILD_LOCK names another file instead (tests: a lock of their own)
#   build_lock_held LOCK          true when this process or one it runs under holds LOCK: an outer
#                                 `flock -o LOCK bash -c '...'`, or a script that took it (taking it again would wait
#                                 for itself forever)
#   build_lock_take LOCK CMD...   when not held: says who holds it, if anyone, waits for it, then runs CMD under it
#                                 (exec); when held, returns, and the caller goes on
#
# Linux only (flock(1) and /proc/locks, as in the cloud environment): without flock, nothing is locked.

build_lock_path() {
    local git
    command -v flock >/dev/null || return 0
    if [ -n "${JELLYFIN_PLUGINS_BUILD_LOCK:-}" ]; then echo "$JELLYFIN_PLUGINS_BUILD_LOCK"; return 0; fi
    git=$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 0
    echo "$git/build.lock"
}

# The lock's "major:minor:inode" as /proc/locks writes it (device numbers in hex, Linux's st_dev encoding).
build_lock_key() {
    local dev ino
    read -r dev ino < <(stat -c '%d %i' "$1") || return 1
    printf '%02x:%02x:%s' $(((dev >> 8) & 0xfff)) $(((dev & 0xff) | ((dev >> 12) & 0xfff00))) "$ino"
}

# The pids /proc/locks names as holding LOCK: the process that took it (flock(1) itself, under `flock -o`).
build_lock_holders() {
    local key
    [ -e "$1" ] && key=$(build_lock_key "$1") || return 0
    awk -v key="$key" '$2 == "FLOCK" && $3 == "ADVISORY" && $6 == key { print $5 }' /proc/locks 2>/dev/null
}

build_lock_held() {
    local holders pid=$BASHPID stat
    holders=" $(build_lock_holders "$1" | tr '\n' ' ') "
    [ "$holders" != "  " ] || return 1
    # This process, then each parent up to init. /proc/<pid>/stat: the name in parentheses (which may hold spaces),
    # then state and the parent's pid.
    while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
        [[ $holders == *" $pid "* ]] && return 0
        stat=$(cat "/proc/$pid/stat" 2>/dev/null) || return 1
        stat=${stat##*) }
        set -- $stat
        pid=$2
    done
    return 1
}

build_lock_take() {
    local lock=$1 pid
    shift
    build_lock_held "$lock" && return 0
    if ! flock -n -o "$lock" true; then
        for pid in $(build_lock_holders "$lock"); do
            echo "waiting for the build lock ($lock), held by pid $pid in $(readlink "/proc/$pid/cwd" 2>/dev/null):" \
                "$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)" >&2
        done
    fi
    exec flock -o "$lock" "$@"
}
