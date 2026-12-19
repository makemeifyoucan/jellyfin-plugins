#!/usr/bin/env bash
# Run by build.sh first, before the tools' tests (acorn) and the browser tests (jsdom): installs the npm packages again
# when node_modules isn't what package-lock.json names (tools/npm-current.js).
#
#   tools/npm-install.sh [offline]   any argument: an offline build (build.sh passes its --refdir)
#
# npm ci empties node_modules first, so it never runs while a worktree shares it: neither through a worktree's link
# to the main checkout's (install there) nor in the main checkout while a worktree links to it (their tests would
# lose their packages mid-run; install once the agents are done). Offline, npm ci would need the registry, so what is
# installed stays.
set -euo pipefail
# No CDPATH: called by a relative path (tools/...), cd would look for that folder there first.
CDPATH= cd -- "$(dirname "$0")/.."
offline="${1:-}"

status=0
node tools/npm-current.js || status=$?
[ "$status" = 0 ] && exit 0
[ "$status" = 2 ] && exit 1
# Any other code (node missing, say) is no answer: stop rather than build on packages nobody checked.
if [ "$status" != 1 ]; then
    echo "tools/npm-current.js ended with $status: the npm packages weren't checked." >&2
    exit 1
fi

if [ -L node_modules ]; then
    echo "node_modules links to $(cd node_modules 2>/dev/null && pwd -P || readlink node_modules): run npm ci" \
        "in that checkout, then build again." >&2
    exit 1
fi

here="$(pwd -P)/node_modules"
linked=()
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

if [ -n "$offline" ] && [ -d node_modules ]; then
    echo "warning: offline build (--refdir): the tests use the packages installed; run npm ci once online." >&2
else
    npm ci --no-audit --no-fund
fi
