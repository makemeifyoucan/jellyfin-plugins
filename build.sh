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
#   ./build.sh --plugin NAME      only that plugin (its folder name; repeatable), as in day-to-day work: each plugin is
#                                 built, tested and run alone, and only the final check before a release (--manifest)
#                                 builds and tests them all together. Tests that load a sibling plugin skip it.
set -euo pipefail
shopt -s nullglob
cd "$(dirname "$0")"

REFDIR="" TESTS=1 PACKAGE_ARGS=() ONLY=()
while [ $# -gt 0 ]; do
    case "$1" in
        --refdir) REFDIR="$2"; shift 2 ;;
        --no-tests) TESTS=0; shift ;;
        --repo) PACKAGE_ARGS+=("$1" "$2"); shift 2 ;;
        --manifest|--replace) PACKAGE_ARGS+=("$1"); shift ;;
        --plugin) ONLY+=("${2%/}"); shift 2 ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done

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

# All plugins first: some tests load the other plugins' DLLs to check that they work side by side.
for plugin in "${PLUGINS[@]}"; do
    for csproj in "$plugin"/Jellyfin.Plugin.*/*.csproj; do
        dotnet build "$csproj" "${PROPS[@]}" -v quiet
    done
done

if [ "$TESTS" = 1 ]; then
    # Each test program prints "N passed, M failed" and exits non-zero on a failure. Some open the built DLL by a
    # relative path, so every suite runs from its own folder.
    for plugin in "${PLUGINS[@]}"; do
        for csproj in "$plugin"/tests/*/*.csproj; do
            suite="$(dirname "$csproj")"
            echo "== $suite"
            (cd "$suite" && dotnet run "${PROPS[@]}" | tail -n 1)
        done
    done
    # Installs the npm packages again when node_modules isn't what package-lock.json names (tools/npm-current.js),
    # not only when it is missing. npm ci empties node_modules first, so it never runs while a worktree shares it:
    # neither through a worktree's link to the main checkout's (the build stops and says to install there) nor in the
    # main checkout while a worktree links to it (their tests would lose their packages mid-run; install once the
    # agents are done). An offline build (--refdir) keeps what is installed, since npm ci would need the registry.
    current=0
    node tools/npm-current.js || current=$?
    if [ "$current" = 2 ]; then
        exit 1
    elif [ "$current" = 1 ]; then
        if [ -L node_modules ]; then
            echo "node_modules links to $(cd node_modules 2>/dev/null && pwd -P || readlink node_modules): run npm ci" \
                "in that checkout, then build again." >&2
            exit 1
        fi
        here="$(pwd -P)/node_modules" linked=()
        while read -r key worktree; do
            if [ "$key" = worktree ] && [ -L "$worktree/node_modules" ] &&
                [ "$(cd "$worktree/node_modules" 2>/dev/null && pwd -P)" = "$here" ]; then
                linked+=("$worktree")
            fi
        done < <(git worktree list --porcelain 2>/dev/null)
        if [ ${#linked[@]} -gt 0 ]; then
            printf 'These worktrees link to this node_modules, which npm ci would empty under them:\n' >&2
            printf '  %s\n' "${linked[@]}" >&2
            echo "Run npm ci here once their agents are done (or remove the worktrees), then build again." >&2
            exit 1
        fi
        if [ -n "$REFDIR" ] && [ -d node_modules ]; then
            echo "warning: offline build (--refdir): the tests use the packages installed; run npm ci once online." >&2
        else
            npm ci --no-audit --no-fund
        fi
    fi
    for plugin in "${PLUGINS[@]}"; do
        for suite in "$plugin"/tests/js/*.test.js; do
            echo "== $suite"
            node "$suite" | tail -n 1
        done
    done
fi

python3 tools/package.py "${PACKAGE_ARGS[@]}"
