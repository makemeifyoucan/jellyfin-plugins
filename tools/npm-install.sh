#!/usr/bin/env bash
# Run by build.sh before the browser tests: tools/npm-install.sh [<build.sh's --refdir>]
set -euo pipefail
cd "$(dirname "$0")/.."
REFDIR="${1:-}"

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
