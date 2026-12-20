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
# Linux only (flock(1) and /proc, as in the cloud environment): without flock, nothing is locked. The waiting message
# finds the holder best with a find that has -printf (GNU find, as in the cloud environment); without one, it names it
# only through /proc/locks.

build_lock_path() {
    local git
    command -v flock >/dev/null || return 0
    if [ -n "${JELLYFIN_PLUGINS_BUILD_LOCK:-}" ]; then echo "$JELLYFIN_PLUGINS_BUILD_LOCK"; return 0; fi
    # Relative to DIR when git gives it so (git before 2.31 has no --path-format=absolute). Without CDPATH: cd would
    # look for git's relative .git there first (another repository's), and print the folder it found into the path.
    git=$(unset CDPATH; cd -- "$1" && git=$(git rev-parse --git-common-dir 2>/dev/null) && cd -- "$git" && pwd -P) ||
        return 0
    # A git folder this user can't write (a checkout mounted read-only, another user's): no lock, as without flock.
    if ! { : >> "$git/build.lock"; } 2>/dev/null; then
        echo "build lock: can't open $git/build.lock: running without it" >&2
        return 0
    fi
    echo "$git/build.lock"
}

# True when the descriptor FD (/proc/PID/fd/N) holds a lock: its fdinfo lists the lock only while it holds it (not once
# unlocked, or after a refused flock -n).
build_lock_fd_locked() {
    grep -q '^lock:.*FLOCK' "${1%/fd/*}/fdinfo/${1##*/}" 2>/dev/null
}

# The parent of the process PID.
build_lock_ppid() {
    awk '/^PPid:/ { print $2 }' "/proc/$1/status" 2>/dev/null
}

# The lock's "major:minor:inode" as /proc/locks writes it (device numbers in hex, Linux's st_dev encoding).
build_lock_key() {
    local dev ino
    read -r dev ino < <(stat -c '%d %i' "$1") || return 1
    printf '%02x:%02x:%s' $(((dev >> 8) & 0xfff)) $(((dev & 0xff) | ((dev >> 12) & 0xfff00))) "$ino"
}

# The pids holding LOCK, one a line, for the waiting message: each process with a descriptor that holds it (flock(1)
# itself, under `flock -o`), found by the lock's path, as build_lock_held finds it. Not first through /proc/locks: its
# device and inode differ from stat's on btrfs subvolumes and overlayfs, and when a shell took the lock (`exec 9>LOCK;
# flock 9`) it names the flock(1) that took it, long gone (its pid maybe another process's since). The shell's children
# share its descriptor: only the topmost holder is named (a child no longer under it, its parent gone or itself
# daemonized, is named too: it still holds the lock; so is one under a process whose descriptors can't be read, such as
# a setuid one, between it and the holder). A descriptor counts when its file is the lock's by device and inode too:
# another container's or chroot's process may hold a file of its own at the same path. When the path finds none (a
# holder whose descriptors this user can't read, another user's or root's under sudo; one that opened the lock by
# another path, or by a path with a tab or a newline; a find without -printf), /proc/locks, which anyone can read, names
# the flock(1) that took it, where its device matches stat's. Only flock(1) is named there: a program that took it
# through flock(2) itself isn't.
build_lock_holders() {
    local path id fd pid held=' ' key comm
    [ -e "$1" ] || return 0
    path=$(readlink -f "$1")
    id=$(stat -L -c '%d:%i' "$1" 2>/dev/null)
    # Every process's descriptors in one find (a readlink for each would start thousands of processes on a desktop),
    # compared with the path exactly (find's -lname takes a pattern). With too many processes for one command line, it
    # finds none, and /proc/locks is asked. The pids are a string, not an array: bash before 4.4 takes an empty array
    # for an unset one under set -u, as the scripts that source this run.
    while IFS= read -r fd; do
        pid=${fd#/proc/}
        pid=${pid%%/*}
        # A process with two descriptors of the lock is named once.
        if [[ $held != *" $pid "* ]] && build_lock_fd_locked "$fd" &&
            [ "$(stat -L -c '%d:%i' "$fd" 2>/dev/null)" = "$id" ]; then held+="$pid "; fi
    done < <(find /proc/[0-9]*/fd -mindepth 1 -maxdepth 1 -printf '%l\t%p\n' 2>/dev/null |
        LOCK_PATH="$path" awk -F '\t' '$1 == ENVIRON["LOCK_PATH"] { print $2 }')
    if [ "$held" != ' ' ]; then
        for pid in $held; do
            [[ $held == *" $(build_lock_ppid "$pid") "* ]] || echo "$pid"
        done
    elif key=$(build_lock_key "$1"); then
        # Only a flock(1) still running, and listed for no other lock nor waiting for one: the one a shell ran to take
        # it has exited, and its pid may be another's since, another flock(1)'s even (a waiter's "-> FLOCK" line names
        # its pid a field later).
        for pid in $(awk -v key="$key" '$2 == "FLOCK" && $3 == "ADVISORY" && $6 == key { held[$5] = 1; next }
            $2 == "->" { other[$6] = 1; next } { other[$5] = 1 }
            END { for (pid in held) if (!(pid in other)) print pid }' /proc/locks 2>/dev/null); do
            if read -r comm 2>/dev/null < "/proc/$pid/comm" && [ "$comm" = flock ]; then echo "$pid"; fi
        done
    fi
}

# Held when this process or a parent holds it through a descriptor of its own: flock(1) under `flock -o`, or a shell
# that took it itself (`exec 9>LOCK; flock 9`), where /proc/locks names the flock(1) that took it, long gone. The file is
# matched by its path, not by /proc/locks' device and inode, which differ from stat's on btrfs subvolumes and overlayfs.
build_lock_held() {
    local pid=$BASHPID path fd
    flock -n -o "$1" true 2>/dev/null && return 1
    path=$(readlink -f "$1")
    # This process, then each parent up to init.
    while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
        for fd in "/proc/$pid/fd/"*; do
            [ "$(readlink "$fd" 2>/dev/null)" = "$path" ] && build_lock_fd_locked "$fd" && return 0
        done
        pid=$(build_lock_ppid "$pid") || return 1
    done
    return 1
}

build_lock_take() {
    local lock=$1 pid cmd cwd named=
    shift
    build_lock_held "$lock" && return 0
    if ! flock -n -o "$lock" true 2>/dev/null; then
        for pid in $(build_lock_holders "$lock"); do
            # A holder that has exited since is left out (an exited one not yet reaped reads an empty command), and
            # another user's folder isn't named. Each read may fail, under the set -e of the scripts that source this.
            cmd=$(tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline") || continue
            cmd=${cmd% }
            [ -n "$cmd" ] || continue
            cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || true
            echo "waiting for the build lock ($lock), held by pid $pid${cwd:+ in $cwd}: $cmd" >&2
            named=1
        done
        # Nobody named: unless it has been let go since (then there is no wait to report).
        if [ -z "$named" ] && ! flock -n -o "$lock" true 2>/dev/null; then
            echo "waiting for the build lock ($lock)" >&2
        fi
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
