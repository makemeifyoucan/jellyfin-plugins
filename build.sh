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
#                                 the shared tools' own tests are skipped while no shared file has changed since they
#                                 last passed here (shared_key)
set -euo pipefail
shopt -s nullglob
CALLER=$PWD
# Under the build lock (tools/build-lock.sh), taken here when nothing this runs under holds it: run again through flock.
. "$(dirname "$0")/tools/build-lock.sh"
build_lock_enter "$(dirname "$0")" "$@"
# No CDPATH: called by a relative path (<folder>/build.sh), cd would look for that folder there first.
CDPATH= cd -- "$(dirname "$0")"

REFDIR="" TESTS=1 PACKAGE_ARGS=() ONLY=()
while [ $# -gt 0 ]; do
    case "$1" in
        # Absolute, from where build.sh was run: MSBuild reads a relative HintPath from each project's folder.
        --refdir) case "$2" in /* | '') REFDIR=$2 ;; *) REFDIR=$CALLER/$2 ;; esac; shift 2 ;;
        --no-tests) TESTS=0; shift ;;
        --repo|--release) PACKAGE_ARGS+=("$1" "${2%/}"); shift 2 ;;
        --manifest|--replace) PACKAGE_ARGS+=("$1"); shift ;;
        --plugin) ONLY+=("${2%/}"); shift 2 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done

# --release names a plugin --manifest releases: said before anything is built, not after the whole build.
if [[ " ${PACKAGE_ARGS[*]} " == *" --release "* && " ${PACKAGE_ARGS[*]} " != *" --manifest "* && " ${PACKAGE_ARGS[*]} " != *" --repo "* ]]; then
    echo "--release names a plugin that --manifest releases: add --manifest" >&2
    exit 2
fi

# A test suite's stdout goes to a log; its stderr still goes to the terminal. A suite passes when it exits 0 and its
# last line with something on it is "N passed, 0 failed" (some print a "name: " first, or more after it: ", 1 skipped"):
# it shows that line and its log is deleted. Exit 0 alone isn't enough: a JS suite whose async chain never settles lets
# Node exit 0 before its summary line. A failing one shows its first 40 FAIL lines and that last line (or says there is
# none: it stopped early), or the log's last 40 lines when it printed no FAIL line (a compile error, a crash, an early
# stop), and keeps its log. The build goes on to the next suite and stops after the group (stop_on_failures), so one run
# names every suite that fails.
LOGS=$(mktemp -d "${TMPDIR:-/tmp}/build-tests.XXXXXX")
FAILED=()
trap '[ ${#FAILED[@]} -gt 0 ] || rm -rf "$LOGS"' EXIT
run_suite() {  # run_suite NAME DIR COMMAND...: COMMAND runs in DIR
    local name=$1 dir=$2 log status=0 fails last
    shift 2
    log="$LOGS/${name//\//_}.log"
    echo "== $name"
    (cd "$dir" && "$@") >"$log" || status=$?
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
stop_on_failures() {
    [ ${#FAILED[@]} -eq 0 ] && return
    echo "${#FAILED[@]} suite(s) failed (logs in $LOGS):" >&2
    printf '  %s\n' "${FAILED[@]}" >&2
    exit 1
}

# What the tools' own tests depend on, as one hash: every file of the repository outside the plugins' folders, ignored
# ones left out, and what they find on the machine (Node.js, .NET, the programs a test is skipped without, and the
# Jellyfin.Controller packages jellyfin-references.test.js reads). Empty outside git: nothing to tell a change by.
shared_key() {
    local plugin outside=()
    git rev-parse --git-dir >/dev/null 2>&1 || return 0
    for plugin in */build.yaml; do outside+=(":(exclude)${plugin%/build.yaml}"); done
    {
        node --version
        dotnet --version
        command -v python3 ffmpeg ffprobe flock
        ls "${NUGET_PACKAGES:-$HOME/.nuget/packages}/jellyfin.controller"
        # A file deleted but not committed is still listed: sha256sum's error, which names it, counts as its hash.
        git ls-files -z --cached --others --exclude-standard -- . "${outside[@]}" | xargs -0 sha256sum
    } 2>&1 | sha256sum || true
}

PROPS=(-c Release -nologo)
[ -n "$REFDIR" ] && PROPS+=("-p:JellyfinRefDir=$REFDIR")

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
        PLUGINS+=("$plugin")
        PACKAGE_ARGS+=(--plugin "$plugin")
    done
    # Tests that load a sibling plugin's DLL when it is built (WebClientFixes, HomeLoadProbe) leave it out.
    PROPS+=(-p:DogEarDll=none -p:ProbeDll=none)
else
    for yaml in */build.yaml; do PLUGINS+=("${yaml%/build.yaml}"); done
fi

if [ "$TESTS" = 1 ]; then
    # What needs no build comes first, so a failure there stops the build before it builds anything: the npm packages
    # (acorn for the tools, jsdom for the browser tests), the repository's own tools (whichever plugins are built), and
    # CLAUDE.md's organization rules in each plugin's shipped scripts (maps, long sections, long functions): what the
    # plugin's tests/organization.json doesn't allow fails, and so does a plugin without that file. Then that each script
    # is the same code served without its comments (tools/check-served.js: nothing but its opening comment spans lines).
    tools/npm-install.sh "$REFDIR"
    TOOLS_PASSED=obj/tools-tests.passed # the shared_key they last passed with, in this checkout
    KEY=$(shared_key)
    if [ ${#ONLY[@]} -gt 0 ] && [ -n "$KEY" ] && [ "$KEY" = "$(cat "$TOOLS_PASSED" 2>/dev/null)" ]; then
        echo "== tools/tests: skipped, they passed here with the same shared files (./build.sh for every plugin runs them)"
    else
        rm -f "$TOOLS_PASSED"
        for suite in tools/tests/*.test.js; do
            run_suite "$suite" . node "$suite"
        done
        stop_on_failures
        if [ -n "$KEY" ]; then
            mkdir -p obj
            echo "$KEY" > "$TOOLS_PASSED"
        fi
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
            run_suite "$suite" "$suite" dotnet run "${PROPS[@]}"
        done
    done
    for plugin in "${PLUGINS[@]}"; do
        for suite in "$plugin"/tests/js/*.test.js; do
            run_suite "$suite" . node "$suite"
        done
    done
    stop_on_failures
fi

python3 tools/package.py "${PACKAGE_ARGS[@]}"
