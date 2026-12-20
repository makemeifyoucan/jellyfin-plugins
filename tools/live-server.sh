#!/bin/bash
# A real Jellyfin server in this container, with this repository's plugins installed from artifacts/, for checking
# settings pages, APIs and device scripts live instead of only in jsdom and stylesheet renders.
#
#   ./build.sh                    (the zips the server installs)
#   flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
#       'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=<Folder>;
#       ./tools/live-server.sh && node tools/live-pages.js out'
#
# The check runs inside the build lock, which the server needs for its whole life (a start outside it is refused,
# naming this command); the trap stops it however the check ends. ./tools/live-server.sh starts (or restarts) it at
# http://127.0.0.1:8096, user "admin"; live-pages.js screenshots the settings page of each plugin it runs, desktop
# and phone; ./tools/live-server.sh stop stops it (and outside the lock, waits for it first).
#
# Needs repo.jellyfin.org and Jellyfin's download mirrors (the jellyfin-plugins cloud environment allows them).
# JELLYFIN_VERSION (default 12.4), JELLYFIN_LIVE_DIR (default /tmp/jellyfin-live), JELLYFIN_LIVE_PASSWORD (default
# "live-test": a throwaway account on a server that only this container can reach).
# JELLYFIN_VERSION may also name a development build (README, *Checking against Jellyfin's next version*): "unstable"
# (the latest weekly build), "unstable-<YYYYMMDDHH>" (one of them), or a release candidate such as "13.0-rc1" (found
# under repo.jellyfin.org's preview/). Each runs in a folder of its own (default /tmp/jellyfin-live-<build>), so the
# stable server's data stays as it is; live-media.py shares its files between the jellyfin-live* folders. One server
# runs at a time: starting one, or stop, stops whichever runs.
# JELLYFIN_LIVE_PLUGINS (default: all): the plugin folders to install, space-separated, e.g. "DogEar" to check one
# plugin alone; the others are removed from the server. "none" installs none, removing every plugin in the data folder
# (this repository's and any other): Jellyfin as it is, to show a bug is Jellyfin's own (CLAUDE.md, fix step 2). Any
# other name stops it at once.
set -euo pipefail

# No CDPATH: called by a relative path (tools/...), cd would look for that folder there first.
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
VERSION=${JELLYFIN_VERSION:-12.4}
REPO=https://repo.jellyfin.org/files/server/linux

# Every live server, whichever folder and whichever script started it (ServerControlInterface's live-two-copies.sh
# starts its own): they all run <folder>/server/jellyfin/jellyfin --datadir <folder>/data, and share port 8096.
stop() {
    local pids
    pids=$(pgrep -f '^[^ ]*/server/jellyfin/jellyfin --datadir ' || true)
    if [ -n "$pids" ]; then
        kill $pids 2>/dev/null || true
        for _ in $(seq 1 20); do kill -0 $pids 2>/dev/null || break; sleep 0.5; done
        # One still running after 10 seconds would keep port 8096 from the next start.
        kill -9 $pids 2>/dev/null || true
        echo "Jellyfin stopped"
    fi
}

# The build lock (tools/build-lock.sh). The server outlives this script, so a start can't hold the lock itself: it runs
# only under one taken around the whole check, which stops it however it ends. A stop takes the lock when nothing this
# runs under holds it, so it waits for another conversation's check instead of stopping its server.
. "$ROOT/tools/build-lock.sh"
LOCK=$(build_lock_path "$ROOT")
if [ "${1:-start}" = stop ]; then
    build_lock_enter "$ROOT" "$@"
    stop
    exit 0
fi
if [ -n "$LOCK" ] && ! build_lock_held "$LOCK"; then
    echo "tools/live-server.sh starts a server only under the build lock, so live checks and builds take turns" \
        "(CLAUDE.md, The lock), with a trap that stops it however the check ends:" >&2
    # quoted as the shell reads it, so the line can be pasted with a space in the checkout's path
    printf '  flock -o %q bash -c %s\n' "$LOCK" \
        "'trap \"./tools/live-server.sh stop\" EXIT; ./tools/live-server.sh && <the checks>'" >&2
    exit 1
fi

# The plugins asked for, checked before anything is downloaded or stopped: a misspelt folder would otherwise be left out
# like any other, and the server would start without the plugin it was meant to check. Names are split on space, tab and
# newline (read -d '' reads past the first line), lose a trailing "/" (shell completion, as build.sh's --plugin), and
# only spaces is as unset.
FOLDERS=()
for yaml in "$ROOT"/*/build.yaml; do FOLDERS+=("$(basename "$(dirname "$yaml")")"); done
read -rd '' -a WANTED <<< "${JELLYFIN_LIVE_PLUGINS:-}" || true
WANTED=("${WANTED[@]%/}")
if [ "${WANTED[*]}" != none ]; then
    for want in "${WANTED[@]}"; do
        if [ "$want" = none ] || [[ " ${FOLDERS[*]} " != *" $want "* ]]; then
            echo "JELLYFIN_LIVE_PLUGINS: \"$want\" isn't a plugin folder (${FOLDERS[*]}), or \"none\" alone" >&2
            exit 1
        fi
    done
fi
# Whether a plugin folder is to be installed: every one when none is named.
wanted() { [ ${#WANTED[@]} = 0 ] || [[ " ${WANTED[*]} " == *" $1 "* ]]; }
# A plugin's zip for the version its build.yaml names: each one to install must be there before a running server is
# stopped, so a missing one (another plugin's, after ./build.sh --plugin) leaves port 8096 as it was.
zip_of() {
    local slug version
    slug=$(echo "$1" | tr '[:upper:]' '[:lower:]')
    version=$(sed -n 's/^version: *"\(.*\)"/\1/p' "$ROOT/$1/build.yaml")
    echo "$ROOT/artifacts/${slug}_$version.zip"
}
for folder in "${FOLDERS[@]}"; do
    if wanted "$folder" && [ ! -f "$(zip_of "$folder")" ]; then
        echo "missing $(zip_of "$folder"): run ./build.sh first" >&2
        exit 1
    fi
done

# The folders a listing on repo.jellyfin.org links to, one a line; none when it can't be read or lists nothing (it
# never fails, so a lookup that finds nothing gets to its own message instead of ending the script under set -e).
listing() { curl -fsSL --max-time 60 "$1" | grep -oE 'href="[^"./][^"]*"' | sed 's/^href="//; s/"$//' || true; }
if [ "$VERSION" = unstable ]; then
    latest=$(listing "$REPO/unstable/" | { grep -E '^[0-9]{10}/$' || true; } | sort | tail -n 1)
    [ -n "$latest" ] || { echo "no unstable build listed at $REPO/unstable/"; exit 1; }
    VERSION=unstable-${latest%/}
fi
case $VERSION in
    unstable-*|*-rc*) DIR=${JELLYFIN_LIVE_DIR:-/tmp/jellyfin-live-$VERSION} ;;
    *) DIR=${JELLYFIN_LIVE_DIR:-/tmp/jellyfin-live} ;;
esac
PASSWORD=${JELLYFIN_LIVE_PASSWORD:-live-test}
BASE=http://127.0.0.1:8096
AUTH='MediaBrowser Client="live-server", Device="container", DeviceId="jellyfin-plugins-live", Version="1.0"'
BIN="$DIR/server/jellyfin/jellyfin"

# A folder holds one build's data: Jellyfin migrates the database it finds to its own version, which an older build
# can't read, so a development build shares its folder with no other build (a newer stable version is Jellyfin's own
# upgrade, as users get it).
development() { case $1 in unstable-*|*-rc*) true ;; *) false ;; esac; }
was=$(cat "$DIR/server/.version" 2>/dev/null || true)
if [ -n "$was" ] && [ "$was" != "$VERSION" ] && [ -d "$DIR/data" ] && { development "$was" || development "$VERSION"; }; then
    echo "$DIR holds $was's data: start $VERSION in a folder of its own (JELLYFIN_LIVE_DIR), or remove that one"
    exit 1
fi

# The server: Jellyfin's portable Linux build, with its web client. The download is redirected to a mirror near the
# container; a mirror the network doesn't allow fails, and the next try usually lands on another.
mkdir -p "$DIR"
TAR="$DIR/jellyfin_$VERSION-amd64.tar.gz"
if [ ! -s "$TAR" ]; then
    case $VERSION in
        # A weekly build: one the listing names (a mistyped or removed one would only fail five downloads).
        unstable-*)
            builds=$(listing "$REPO/unstable/")
            echo "$builds" | grep -qxF -- "${VERSION#unstable-}/" ||
                { echo "no $VERSION build under $REPO/unstable/ (the latest: $(echo "$builds" | grep -E '^[0-9]{10}/$' | sort | tail -n 3 | tr '\n' ' '))"; exit 1; }
            URL="$REPO/unstable/${VERSION#unstable-}/amd64/jellyfin_${VERSION#unstable-}-amd64.tar.gz" ;;
        # A release candidate: its folder under preview/, and the amd64 tarball in it (the layout is Jellyfin's to pick).
        # The name is matched whole: 13.0-rc1 isn't in v13.0-rc10/ or v113.0-rc1/.
        *-rc*)
            previews=$(listing "$REPO/preview/")
            folder=$(echo "$previews" | { grep -E -- "(^|[^0-9.])${VERSION//./\\.}([^0-9]|$)" || true; } | head -n 1)
            file=${folder:+$(listing "$REPO/preview/${folder}amd64/" | { grep -E 'amd64\.tar\.gz$' || true; } | head -n 1)}
            [ -n "$file" ] || { echo "no $VERSION build under $REPO/preview/ (it lists: $(echo "${previews:-nothing}" | tr '\n' ' '))"; exit 1; }
            URL="$REPO/preview/${folder}amd64/$file" ;;
        *) URL="$REPO/stable/v$VERSION/amd64/jellyfin_$VERSION-amd64.tar.gz" ;;
    esac
    for try in 1 2 3 4 5; do
        curl -fsSL --max-time 600 -o "$TAR.part" "$URL" && mv "$TAR.part" "$TAR" && break
        echo "download failed (try $try), retrying"
        sleep 3
    done
    [ -s "$TAR" ] || { echo "could not download Jellyfin $VERSION: is repo.jellyfin.org (and its mirrors) allowed?"; exit 1; }
fi
# Whichever server runs, stopped before its files are replaced.
stop
if [ ! -x "$BIN" ] || [ "$was" != "$VERSION" ]; then
    rm -rf "$DIR/server"
    mkdir -p "$DIR/server"
    tar -xzf "$TAR" -C "$DIR/server"
    echo "$VERSION" > "$DIR/server/.version"
fi

# The plugins: each plugin's zip for the version its build.yaml names, fresh on every start.
mkdir -p "$DIR/data/plugins" "$DIR/cache" "$DIR/log"
# A plugin's folders from earlier starts: this script's (<slug>_<version>) and one Jellyfin installed itself from a
# repository, which takes the plugin's name (Home Load Probe_1.0.5.0). Left there, Jellyfin loads it beside the fresh
# build, or keeps it in the fresh build's place when the versions match.
# The name is matched as written, its glob characters escaped; without one, only the slug is.
remove_old() {
    local named=()
    [ -n "$name" ] && named=(-o -name "$(printf '%s' "$name" | sed 's/[][*?\\]/\\&/g')_*")
    find "$DIR/data/plugins" -maxdepth 1 \( -iname "${slug}_*" "${named[@]}" \) -exec rm -rf {} +
}
for folder in "${FOLDERS[@]}"; do
    yaml=$ROOT/$folder/build.yaml
    slug=$(echo "$folder" | tr '[:upper:]' '[:lower:]')
    name=$(sed -n 's/^name: *"\(.*\)"/\1/p' "$yaml")
    if ! wanted "$folder"; then
        remove_old
        echo "left out $folder"
        continue
    fi
    version=$(sed -n 's/^version: *"\(.*\)"/\1/p' "$yaml")
    zip=$(zip_of "$folder")
    remove_old
    python3 -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$zip" "$DIR/data/plugins/${slug}_$version"
    echo "installed $folder $version"
done
# "none" is Jellyfin as it is: a plugin installed in this data folder some other way (from a repository, through the
# dashboard, a link to a build) goes too; rm removes a link, not what it points to. Plugin settings stay in
# configurations/.
if [ "${WANTED[*]}" = none ]; then
    find "$DIR/data/plugins" -mindepth 1 -maxdepth 1 ! -name configurations -printf 'removed %f\n' -exec rm -rf {} +
fi

FFMPEG=$(command -v ffmpeg || true)
nohup "$BIN" --datadir "$DIR/data" --cachedir "$DIR/cache" --logdir "$DIR/log" \
    --webdir "$DIR/server/jellyfin/jellyfin-web" ${FFMPEG:+--ffmpeg "$FFMPEG"} > "$DIR/server.log" 2>&1 &

# Jellyfin answers once early in its startup and then refuses for a moment: wait for its own "Startup complete".
up() { grep -q "Startup complete" "$DIR/server.log" 2>/dev/null && curl -fs -o /dev/null "$BASE/System/Info/Public"; }
for _ in $(seq 1 90); do
    up && break
    sleep 2
done
up || { echo "Jellyfin didn't start; see $DIR/server.log"; exit 1; }

# The first-run wizard, once per data folder.
# (Jellyfin has answered with both "startupWizardCompleted" and "StartupWizardCompleted".)
if curl -fs "$BASE/System/Info/Public" | grep -qi '"startupWizardCompleted":false'; then
    json='Content-Type: application/json'
    curl -fs -o /dev/null -X POST "$BASE/Startup/Configuration" -H "$json" -d '{"UICulture":"en-US","MetadataCountryCode":"US","PreferredMetadataLanguage":"en"}'
    curl -fs -o /dev/null "$BASE/Startup/User"
    curl -fs -o /dev/null -X POST "$BASE/Startup/User" -H "$json" -d "{\"Name\":\"admin\",\"Password\":\"$PASSWORD\"}"
    curl -fs -o /dev/null -X POST "$BASE/Startup/RemoteAccess" -H "$json" -d '{"EnableRemoteAccess":true,"EnableAutomaticPortMapping":false}'
    curl -fs -o /dev/null -X POST "$BASE/Startup/Complete"
fi

# Signing in works a few seconds after the server answers; then list what loaded.
for _ in $(seq 1 30); do
    token=$(curl -fs -X POST "$BASE/Users/AuthenticateByName" -H 'Content-Type: application/json' -H "Authorization: $AUTH" \
        -d "{\"Username\":\"admin\",\"Pw\":\"$PASSWORD\"}" | python3 -c 'import json, sys; print(json.load(sys.stdin)["AccessToken"])' 2>/dev/null) && break
    sleep 2
done
[ -n "${token:-}" ] || { echo "couldn't sign in as admin; see $DIR/server.log"; exit 1; }
# Jellyfin's own plugins carry the server's version (13.0.0.0 on 13.0.0), whatever JELLYFIN_VERSION named the build.
server=$(curl -fs "$BASE/System/Info/Public" | python3 -c 'import json, sys; print(json.load(sys.stdin)["Version"])')
curl -fs "$BASE/Plugins" -H "Authorization: $AUTH, Token=\"$token\"" |
    python3 -c 'import json, sys; [print(" ", p["Name"], p["Version"], p["Status"]) for p in json.load(sys.stdin) if not p["Version"].startswith(sys.argv[1])]' "$server"
echo "Jellyfin $VERSION at $BASE/web/ (admin / $PASSWORD); log: $DIR/server.log"
