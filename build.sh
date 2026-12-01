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
set -euo pipefail
shopt -s nullglob
cd "$(dirname "$0")"

REFDIR="" TESTS=1 PACKAGE_ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --refdir) REFDIR="$2"; shift 2 ;;
        --no-tests) TESTS=0; shift ;;
        --repo) PACKAGE_ARGS+=("$1" "$2"); shift 2 ;;
        --manifest|--replace) PACKAGE_ARGS+=("$1"); shift ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done

PROPS=(-c Release -nologo)
[ -n "$REFDIR" ] && PROPS+=("-p:JellyfinRefDir=$REFDIR")

PLUGINS=()
for yaml in */build.yaml; do PLUGINS+=("${yaml%/build.yaml}"); done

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
    [ -d node_modules ] || npm ci --no-audit --no-fund
    for plugin in "${PLUGINS[@]}"; do
        for suite in "$plugin"/tests/js/*.test.js; do
            echo "== $suite"
            node "$suite" | tail -n 1
        done
    done
fi

python3 tools/package.py "${PACKAGE_ARGS[@]}"
