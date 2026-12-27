#!/usr/bin/env bash
# Builds every plugin in this repository (each top-level folder with a build.yaml), runs their tests, and packages
# each one as a release zip in artifacts/: the plugin DLL and a meta.json, the layout Jellyfin unpacks into
# plugins/<Name>_<version>/.
#
#   ./build.sh                    build against NuGet's Jellyfin 12 packages
#   ./build.sh --refdir DIR       build against a folder of Jellyfin's DLLs instead (offline)
#   ./build.sh --no-tests         skip the tests
#   ./build.sh --manifest         also add new versions to manifest.json and print the GitHub release to create for
#                                 each (one release per plugin version, tagged <plugin>-<version>)
#   ./build.sh --repo OWNER/NAME  the same, naming the GitHub repository (needed until manifest.json names it)
#   ./build.sh --replace          with --manifest: a listed version that was never published takes the new build
#   ./build.sh --release NAME     with --manifest: a plugin this run releases (its folder name; repeatable): its version
#                                 must be new; another plugin's version changed since its release is only warned of
#   ./build.sh --plugin NAME      only that plugin (its folder name; repeatable), as in day-to-day work: each plugin is
#                                 built, tested and run alone, and only the final check before a release (--manifest)
#                                 builds and tests them all together. Tests that load a sibling plugin skip it, and
#                                 the shared tools' own tests are skipped when they already passed with the shared
#                                 files as they are (tools_passed_file)
#   ./build.sh --jobs N           at most N test suites at once: by default 4, or one per processor when there are fewer
set -euo pipefail
shopt -s nullglob
CALLER=$PWD
# Under the build lock (tools/build-lock.sh), taken here when nothing this runs under holds it: run again through flock.
. "$(dirname "$0")/tools/build-lock.sh"
build_lock_enter "$(dirname "$0")" "$@"
# No CDPATH: called by a relative path (<folder>/build.sh), cd would look for that folder there first.
CDPATH= cd -- "$(dirname "$0")"

REFDIR="" TESTS=1 PACKAGE_ARGS=() ONLY=()
JOBS=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
[ "$JOBS" -le 4 ] || JOBS=4
while [ $# -gt 0 ]; do
    case "$1" in
        # Absolute, from where build.sh was run: MSBuild reads a relative HintPath from each project's folder.
        --refdir) case "$2" in /* | '') REFDIR=$2 ;; *) REFDIR=$CALLER/$2 ;; esac; shift 2 ;;
        --no-tests) TESTS=0; shift ;;
        --repo|--release) PACKAGE_ARGS+=("$1" "${2%/}"); shift 2 ;;
        --manifest|--replace) PACKAGE_ARGS+=("$1"); shift ;;
        --plugin) ONLY+=("${2%/}"); shift 2 ;;
        --jobs) JOBS=$2; shift 2 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done

if ! [[ $JOBS =~ ^[1-9][0-9]*$ ]]; then
    echo "--jobs takes how many test suites run at once, 1 or more: not '$JOBS'" >&2
    exit 2
fi
# For a suite that runs several tests at once itself (DogEar's tests/Combining): no more than this.
export BUILD_JOBS=$JOBS

# --release names a plugin --manifest releases: said before anything is built, not after the whole build.
if [[ " ${PACKAGE_ARGS[*]} " == *" --release "* && " ${PACKAGE_ARGS[*]} " != *" --manifest "* && " ${PACKAGE_ARGS[*]} " != *" --repo "* ]]; then
    echo "--release names a plugin that --manifest releases: add --manifest" >&2
    exit 2
fi

# The test suites run in groups (the tools', the plugins'), up to JOBS of a group at once: start_suite starts each, and
# finish_suites waits for them and stops the build after the group when one failed, so one run names every suite that
# fails. show_suites shows the results in the order the suites were started: the name of the first one still to end, and
# its result once it has.
#
# A suite's stdout goes to a log. It passes when it exits 0 and its last line with something on it is "N passed, 0
# failed" (some print a "name: " first, or more after it: ", 1 skipped"): it shows that line and its log is deleted. Exit
# 0 alone isn't enough: a JS suite whose async chain never settles lets Node exit 0 before its summary line. A failing
# one shows its first 40 FAIL lines and that last line (or says there is none: it stopped early), or the log's last 40
# lines when it printed no FAIL line (a compile error, a crash, an early stop), and keeps its log. Its stderr is shown
# with its result.
LOGS=$(mktemp -d "${TMPDIR:-/tmp}/build-tests.XXXXXX")
SUITES=() # the group's suites whose results aren't shown yet, in their order
NAMED="" FAILED=() # the last name shown; the suites that failed
trap end_build EXIT
suite_log() { echo "$LOGS/${1//\//_}.log"; }
start_suite() {  # start_suite NAME DIR COMMAND...: COMMAND runs in DIR, once fewer than JOBS suites run
    while [ "$(jobs -pr | wc -l)" -ge "$JOBS" ]; do
        wait -n || true
        show_suites
    done
    local name=$1 dir=$2 log
    log=$(suite_log "$name")
    shift 2
    SUITES+=("$name")
    # In a process group of its own (set -m), which end_build can end whole, and which ends itself once the build is
    # gone however it went. Without the terminal: a suite that reads or sets it from there (ffmpeg does) is stopped
    # until it is in the foreground, which it never is. Its status goes to a file: bash forgets that of a job that
    # ended a while ago once another process gets its number.
    set -m
    {
        set +e
        (while kill -0 $$ 2>/dev/null; do sleep 1; done; kill -KILL 0) &
        (cd "$dir" && "$@")
        echo $? > "$log.status"
        kill $!
    } </dev/null >"$log" 2>"$log.err" &
    set +m
    show_suites
}
show_suites() {
    while [ ${#SUITES[@]} -gt 0 ]; do
        [ "$NAMED" = "${SUITES[0]}" ] || echo "== ${SUITES[0]}"
        NAMED=${SUITES[0]}
        [ -s "$(suite_log "${SUITES[0]}").status" ] || return 0
        show_result "${SUITES[0]}"
        SUITES=("${SUITES[@]:1}")
    done
}
show_result() {  # show_result NAME, of a suite that has ended and whose name is shown
    local name=$1 log status fails last
    log=$(suite_log "$name")
    status=$(cat "$log.status")
    cat "$log.err" >&2
    rm "$log.err" "$log.status"
    # -a: a NUL byte in its output would make grep take the log for binary and print none of it.
    last=$(grep -av '^[[:space:]]*$' "$log" | tail -n 1 || true)
    if [ "$status" = 0 ]; then
        if [[ $last =~ (^|: )[0-9]+\ passed,\ 0\ failed([^[:alnum:]_]|$) ]]; then
            echo "$last"
            rm "$log"
            return
        fi
        echo "   exit 0, with no \"N passed, 0 failed\" line last: it stopped early, or its summary counts failures"
    fi
    fails=$(grep -c '^FAIL' "$log" || true)
    if [ "$fails" -gt 0 ]; then
        grep -m 40 '^FAIL' "$log"
        [ "$fails" -le 40 ] || echo "   ... and $((fails - 40)) more FAIL lines in its log"
        if [[ $last =~ (^|: )[0-9]+\ passed,\ [0-9]+\ failed([^[:alnum:]_]|$) ]]; then
            echo "$last"
        else
            echo "   (no \"N passed, M failed\" line: it stopped early)"
        fi
    else
        tail -n 40 "$log"
    fi
    echo "   exit $status; its stdout: $log"
    FAILED+=("$name")
}
finish_suites() {
    local running log
    while running=$(jobs -pr); show_suites; [ ${#SUITES[@]} -gt 0 ]; do
        if [ -n "$running" ]; then wait -n || true; continue; fi
        log=$(suite_log "${SUITES[0]}")
        echo "none: something ended it" > "$log.status"
    done
    [ ${#FAILED[@]} -eq 0 ] && return
    echo "${#FAILED[@]} suite(s) failed (logs in $LOGS):" >&2
    printf '  %s\n' "${FAILED[@]}" >&2
    exit 1
}
# However the build ends: when it is stopped (Ctrl+C, a timeout), it leaves no suite running, and says which results it
# hadn't shown. The logs stay then, and after a failure. Nothing cuts this short: no second signal, no closed pipe.
end_build() {
    trap '' INT TERM HUP PIPE
    set +e
    local i running
    mapfile -t running < <(jobs -pr | sed 's/^/-/')
    if [ ${#running[@]} -gt 0 ]; then
        kill -TERM -- "${running[@]}" 2>/dev/null
        # A .NET program with a web host goes on after that.
        for ((i = 0; i < 20; i++)); do kill -0 -- "${running[@]}" 2>/dev/null || break; sleep 0.1; done
        kill -KILL -- "${running[@]}" 2>/dev/null
    fi
    if [ ${#SUITES[@]} -gt 0 ]; then
        echo "The build was stopped before it showed these suites' results. What they printed is in $LOGS:" >&2
        printf '  %s\n' "${SUITES[@]}" >&2
    elif [ ${#FAILED[@]} -eq 0 ]; then
        rm -rf "$LOGS"
    fi
}

# The empty file whose presence says the tools' own tests passed with what they depend on as it is now. It is in the git
# folder every worktree shares, named by a hash of every file outside the plugins' folders (not the ignored ones) and of
# what the tests find on the machine: the versions of the programs they run, the npm packages installed (npm's own list
# of them: an offline build's may not be the lock file's), the app's script live-start.test.js runs, and the
# Jellyfin.Controller packages jellyfin-references.test.js reads. Nothing outside git, when that folder can't be
# written, without a HOME (the package cache is there), or with FAKE_JELLYFIN (three of them test the fake it names, not
# the repository's): they run every time.
tools_passed_file() {
    local dir files=$LOGS/shared-files hash program
    [ -n "${HOME:-}" ] && [ -z "${FAKE_JELLYFIN:-}" ] || return 0
    dir=$(git rev-parse --git-common-dir 2>/dev/null)/tools-tests-passed || return 0
    { mkdir -p "$dir" && [ -w "$dir" ]; } 2>/dev/null || return 0
    # Without a worktree inside this checkout, which git lists as a folder.
    git ls-files -z --cached --others --exclude-standard -- . "${ALL[@]/#/:(exclude)}" 2>/dev/null |
        grep -zv '/$' > "$files" || return 0
    # What isn't there (a file deleted but not committed, a program) is an error or no line, and part of the hash.
    hash=$({
        for program in node dotnet git flock python3 perl; do "$program" --version; done
        ffmpeg -version
        ffprobe -version
        ls "${NUGET_PACKAGES:-$HOME/.nuget/packages}/jellyfin.controller"
        sha256sum node_modules/.package-lock.json \
            "${JELLYFIN_ANDROID:-../jellyfin/jellyfin-android}/app/src/main/assets/native/nativeshell.js"
        xargs -0 sha256sum < "$files"
    } 2>&1 | sha256sum)
    rm "$files" # a failing suite's log is all that stays in LOGS
    echo "$dir/${hash%% *}"
}

PROPS=(-c Release -nologo)
[ -n "$REFDIR" ] && PROPS+=("-p:JellyfinRefDir=$REFDIR")

ALL=(*/build.yaml)
ALL=("${ALL[@]%/build.yaml}")
PLUGINS=()
if [ ${#ONLY[@]} -gt 0 ]; then
    for arg in "${PACKAGE_ARGS[@]}"; do
        if [ "$arg" = --manifest ] || [ "$arg" = --repo ]; then
            echo "--manifest builds and tests every plugin together (the final check before a release): leave out --plugin" >&2
            exit 2
        fi
    done
    for plugin in "${ONLY[@]}"; do
        [ -f "$plugin/build.yaml" ] || { echo "no plugin folder $plugin (one with a build.yaml)" >&2; exit 2; }
        [[ " ${PLUGINS[*]} " != *" $plugin "* ]] || continue # named twice
        PLUGINS+=("$plugin")
        PACKAGE_ARGS+=(--plugin "$plugin")
    done
    # Tests that load a sibling plugin's DLL when it is built (WebClientFixes, HomeLoadProbe) leave it out.
    PROPS+=(-p:DogEarDll=none -p:ProbeDll=none)
else
    PLUGINS=("${ALL[@]}")
fi

if [ "$TESTS" = 1 ]; then
    # What needs no build comes first, so a failure there stops the build before it builds anything: the npm packages
    # (acorn for the tools, jsdom for the browser tests), the repository's own tools (whichever plugins are built), and
    # CLAUDE.md's organization rules in each plugin's shipped scripts (maps, long sections, long functions): what the
    # plugin's tests/organization.json doesn't allow fails, and so does a plugin without that file. Then that each script
    # is the same code served without its comments (nothing but its opening comment spans lines), and declares no name
    # twice in a function (tools/check-served.js).
    tools/npm-install.sh "$REFDIR"
    TOOLS_PASSED=$(tools_passed_file)
    if [ ${#ONLY[@]} -gt 0 ] && [ -f "$TOOLS_PASSED" ]; then
        echo "== tools/tests: skipped, they passed with the same shared files (a build of every plugin runs them)"
    else
        rm -f "$TOOLS_PASSED"
        for suite in tools/tests/*.test.js; do
            start_suite "$suite" . node "$suite"
        done
        finish_suites
        # Not when one of the files changed while they ran.
        if [ -n "$TOOLS_PASSED" ] && [ "$TOOLS_PASSED" = "$(tools_passed_file)" ]; then touch "$TOOLS_PASSED"; fi
    fi
    for plugin in "${PLUGINS[@]}"; do
        echo "== organization: $plugin"
        node tools/check-organization.js "$plugin"
        echo "== served: $plugin"
        node tools/check-served.js "$plugin"
    done
fi

# All plugins first: some tests load the other plugins' DLLs to check that they work side by side.
for plugin in "${PLUGINS[@]}"; do
    for csproj in "$plugin"/Jellyfin.Plugin.*/*.csproj; do
        # A compiler or analyzer warning fails it, unused usings included (Directory.Build.targets, the root .editorconfig).
        dotnet build "$csproj" "${PROPS[@]}" -v quiet
    done
done

if [ "$TESTS" = 1 ]; then
    # Each DLL holds its plugin's scripts as tools/strip.js leaves them (tools/check-embedded.js), before the suites that
    # check what the plugin sends.
    for plugin in "${PLUGINS[@]}"; do
        echo "== embedded: $plugin"
        node tools/check-embedded.js "$plugin"
    done
    # Each test program prints a failing check as a line starting with FAIL, ends with "N passed, M failed", and exits
    # non-zero on a failure. Some open the built DLL by a relative path, so every C# suite runs from its own folder.
    for plugin in "${PLUGINS[@]}"; do
        for csproj in "$plugin"/tests/*/*.csproj; do
            suite="$(dirname "$csproj")"
            start_suite "$suite" "$suite" dotnet run "${PROPS[@]}"
        done
    done
    for plugin in "${PLUGINS[@]}"; do
        for suite in "$plugin"/tests/js/*.test.js; do
            start_suite "$suite" . node "$suite"
        done
    done
    finish_suites
fi

python3 tools/package.py "${PACKAGE_ARGS[@]}"
