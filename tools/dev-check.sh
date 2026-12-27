#!/bin/bash
# Every plugin on a development build of Jellyfin, a release candidate first (README, *Checking against Jellyfin's next
# version*): each plugin compiled against the build's DLLs, then the zips in artifacts/ (built against the stable
# version, as users would install them) installed together on it, each loaded, test media scanned, every settings page
# opened in desktop and phone sizes. The build's jellyfin-web is read too, for an order of its code DogEar's player rests
# on (tools/check-stream-change.js).
#
#   ./build.sh --no-tests                                        (the zips the server installs)
#   ./tools/dev-check.sh 13.0-rc1                                (or unstable, unstable-<YYYYMMDDHH>)
#
# The compile runs in a temporary git worktree of HEAD, removed afterwards, so artifacts/ and each plugin's bin and obj
# stay as they are. The server runs in the build's own folder (tools/live-server.sh), and is stopped however the check
# ends. Prints each check's result, and exits 1 when one failed. A plugin's own checks on the build (Web Client Fixes'
# fixes on its jellyfin-web, DogEar's player) run apart, with that plugin alone.
set -uo pipefail

# No CDPATH: called by a relative path (tools/...), cd would look for that folder there first.
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
case "${1:-}" in
    unstable | unstable-* | *-rc*) ;; # the names tools/live-server.sh takes as a development build
    *) echo "usage: $0 <unstable | unstable-YYYYMMDDHH | VERSION-rcN>: a development build of Jellyfin"; exit 2 ;;
esac
# The whole check under the build lock (tools/build-lock.sh), once its argument is known good: taken here when nothing
# this runs under holds it.
. "$ROOT/tools/build-lock.sh"
build_lock_enter "$ROOT" "$@"
cd "$ROOT"
export JELLYFIN_VERSION=$1
# Every plugin, in the build's own folder: a JELLYFIN_LIVE_DIR left exported for another build would put this one over
# that build's data (Jellyfin migrates a database it finds to its own version).
unset JELLYFIN_LIVE_PLUGINS JELLYFIN_LIVE_DIR
WORKTREE=$(mktemp -du)
cleanup() {
    ./tools/live-server.sh stop >/dev/null
    [ -d "$WORKTREE" ] && git worktree remove --force "$WORKTREE"
}
trap cleanup EXIT

FAILED=()
result() { # name, exit status
    if [ "$2" = 0 ]; then echo "ok   $1"; else echo "FAIL $1"; FAILED+=("$1"); fi
}

# The server, with every plugin's zip, its output shown as it comes (a new build's download takes minutes): its last
# line names its folder ("...; log: <folder>/server.log"), where it keeps the build's name.
out=$(mktemp)
./tools/live-server.sh 2>&1 | tee "$out" | sed -u 's/^/  /'
status=${PIPESTATUS[0]}
export JELLYFIN_LIVE_DIR=$(sed -n 's/.*; log: \(.*\)\/server\.log$/\1/p' "$out" | tail -n 1)
rm -f "$out"
result "the server starts, every plugin installed" $status
[ $status = 0 ] || exit 1
BUILD=$(cat "$JELLYFIN_LIVE_DIR/server/.version")
DLLS="$JELLYFIN_LIVE_DIR/server/jellyfin"

# Each plugin loaded: Jellyfin lists it as Active (not NotSupported, Malfunctioned or missing).
python3 - "$ROOT" <<'EOF'
import json, os, pathlib, re, sys, urllib.request
base, auth = 'http://127.0.0.1:8096', 'MediaBrowser Client="dev-check", Device="container", DeviceId="jellyfin-plugins-dev", Version="1.0"'
def call(path, token=None, body=None):
    req = urllib.request.Request(base + path, data=body and json.dumps(body).encode(), method='POST' if body else 'GET',
                                 headers={'Authorization': auth + (f', Token="{token}"' if token else ''), 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as res:
        return json.load(res)
token = call('/Users/AuthenticateByName', body={'Username': 'admin', 'Pw': os.environ.get('JELLYFIN_LIVE_PASSWORD', 'live-test')})['AccessToken']
loaded = {p['Name']: p for p in call('/Plugins', token)}
bad = 0
for yaml in sorted(pathlib.Path(sys.argv[1]).glob('*/build.yaml')):
    name = re.search(r'^name: *"(.*)"', yaml.read_text(), re.M).group(1)
    status = loaded.get(name, {}).get('Status', 'not listed')
    print(f'  {name}: {status}')
    bad += status != 'Active'
sys.exit(1 if bad else 0)
EOF
result "every plugin loaded (Active)" $?

# Each plugin compiled against the build's own DLLs, in a worktree of HEAD (the zips are the working tree's, so
# uncommitted plugin changes are named).
git status --porcelain -- '*/Jellyfin.Plugin.*' 2>/dev/null | sed 's/^/  not committed, so not compiled: /'
if git worktree add -q --detach "$WORKTREE" HEAD; then
    for project in "$WORKTREE"/*/Jellyfin.Plugin.*/*.csproj; do
        name=$(basename "$(dirname "$(dirname "$project")")")
        log=$(dotnet build "$project" -c Release -p:JellyfinRefDir="$DLLS" -nologo -v q 2>&1)
        status=$?
        # Directory.Build.targets' warnings (a DLL this build lacks) whatever the result, and the errors of a failure.
        shown='JellyfinRefDir:'; [ $status = 0 ] || shown="$shown|error"
        echo "$log" | grep -E "$shown" | sed "s|$WORKTREE/||; s/^/  /" | sort -u | head -n 20
        result "$name compiles against $BUILD" $status
    done
else
    result "a worktree of HEAD, for the compile" 1
fi

# What the plugins' tests can't see change: the fake Jellyfin they run on copies this order.
node tools/check-stream-change.js "$DLLS/jellyfin-web" 2>&1 | sed 's/^/  /'
result "jellyfin-web changes a stream in the order DogEar's player rests on (tools/check-stream-change.js)" "${PIPESTATUS[0]}"

# The shared test media, scanned on the build, and every plugin's settings page.
./tools/live-media.py --sets movies,shows,music,books,livetv 2>&1 | sed 's/^/  /'
result "test media made and scanned (tools/live-media.py)" "${PIPESTATUS[0]}"
node tools/live-pages.js "$JELLYFIN_LIVE_DIR/pages" 2>&1 | sed 's/^/  /'
result "every settings page opens (tools/live-pages.js, screenshots in $JELLYFIN_LIVE_DIR/pages)" "${PIPESTATUS[0]}"

if [ ${#FAILED[@]} -gt 0 ]; then
    echo "Jellyfin $BUILD (in $JELLYFIN_LIVE_DIR): ${#FAILED[@]} check(s) failed"
    exit 1
fi
echo "Jellyfin $BUILD (in $JELLYFIN_LIVE_DIR): every check passed"
