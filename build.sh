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
#                                 builds and tests them all together. Tests that load a sibling plugin skip it.
set -euo pipefail
shopt -s nullglob
CALLER=$PWD
cd "$(dirname "$0")"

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
    # What needs no build comes first, so a failure there stops the build at once: the npm packages (acorn for the
    # tools, jsdom for the browser tests), the repository's own tools (whichever plugins are built), and CLAUDE.md's
    # organization rules in each plugin's shipped scripts (maps, long sections, long functions): what the plugin's
    # tests/organization.json doesn't allow fails; with no such file yet, what is found is only printed.
    tools/npm-install.sh "$REFDIR"
    for suite in tools/tests/*.test.js; do
        echo "== $suite"
        node "$suite" | tail -n 1
    done
    for plugin in "${PLUGINS[@]}"; do
        echo "== organization: $plugin"
        node tools/check-organization.js "$plugin"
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
    # Each test program prints "N passed, M failed" and exits non-zero on a failure. Some open the built DLL by a
    # relative path, so every suite runs from its own folder.
    for plugin in "${PLUGINS[@]}"; do
        for csproj in "$plugin"/tests/*/*.csproj; do
            suite="$(dirname "$csproj")"
            echo "== $suite"
            (cd "$suite" && dotnet run "${PROPS[@]}" | tail -n 1)
        done
    done
    for plugin in "${PLUGINS[@]}"; do
        for suite in "$plugin"/tests/js/*.test.js; do
            echo "== $suite"
            node "$suite" | tail -n 1
        done
    done
fi

python3 tools/package.py "${PACKAGE_ARGS[@]}"
