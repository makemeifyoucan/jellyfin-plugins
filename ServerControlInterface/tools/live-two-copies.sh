#!/bin/bash
# Two copies of the plugin in one real Jellyfin, as after an older version is installed over a newer one: Jellyfin 12.4
# keeps the newer one superseded and loads both, for one start. Starts Jellyfin with this build, adds a second copy
# built as a newer version (the build's version, its last part one higher) and marked superseded, restarts, and checks
# that one copy acts and the other stands aside, with the warning naming the newer copy and its folder: one script tag,
# each page listed once, the plugin's API and Jellyfin's API docs answering, the settings file whole. The settings file
# is a link to a file elsewhere: a save through Jellyfin's settings API writes through it, the new file written beside
# the one it links to and moved over it. Then what the warning says: the dashboard's Plugins page shows only the copy
# that runs, and a plain restart deletes the older copy and loads the newer one alone.
#   ./build.sh --plugin ServerControlInterface
#   ServerControlInterface/tools/live-two-copies.sh
# It starts and stops the server itself, so the whole check runs under the build lock (CLAUDE.md The lock): taken here,
# as build.sh does, when nothing it runs under holds it (an outer `flock -o`). Its trap stops the server however it ends.
set -euo pipefail
. "$(dirname "$0")/../../tools/build-lock.sh"
build_lock_enter "$(dirname "$0")" "$@"
CDPATH= cd -- "$(dirname "$0")/../.." # with no CDPATH: a relative path could land in a folder it names
D=${JELLYFIN_LIVE_DIR:-/tmp/jellyfin-live}
BASE=http://127.0.0.1:8096
ID=cbf53e64-2d62-4883-9b0c-d1e8e0991e94 # the plugin's
API="$BASE/Plugins/$ID/Configuration" # Jellyfin's settings API, as the settings page saves
version=$(sed -n 's/^version: *"\(.*\)"/\1/p' ServerControlInterface/build.yaml)
[ -n "$version" ] || { echo "couldn't read the version from ServerControlInterface/build.yaml"; exit 1; }
newer="${version%.*}.$(( ${version##*.} + 1 ))"
installed="$D/data/plugins/servercontrolinterface_$version"
copy="$D/data/plugins/servercontrolinterface_$newer"
settings="$D/data/plugins/configurations/Jellyfin.Plugin.ServerControlInterface.xml"
elsewhere="$D/sci-settings-elsewhere.xml"
kept="$D/sci-settings-kept.xml" # the live server's own settings, put back at the end
newer_build=$(mktemp -d)
# However it ends: a build still running stopped, the server stopped, the second copy removed and the settings file the
# one it was (or none, as before), so the next live check runs with one copy and its own settings as before. Every step
# runs (set -e would hold in the trap too, and end it at the first that fails); the run keeps its own exit status.
trap 'set +e; [ -z "${building:-}" ] || { kill "$building" 2>/dev/null; wait "$building" 2>/dev/null; }; ./tools/live-server.sh stop >/dev/null; rm -rf "$copy" "$newer_build"; if [ -f "$kept" ]; then rm -f "$settings"; mv "$kept" "$settings"; elif [ -L "$settings" ]; then rm -f "$settings"; fi; rm -f "$elsewhere"' EXIT
# A real newer build, its assembly's version the manifest's: Jellyfin saves a loaded copy's manifest as active only when
# the two match (PluginManager.cs:635-652), and only then deletes the older copy at the next start, as it does after a
# real install. Built into folders of its own, so the build's own output stays as it is; built while the server makes
# its first start, which takes as long.
dotnet build ServerControlInterface/Jellyfin.Plugin.ServerControlInterface -c Release -v quiet -nologo -p:AssemblyVersion="$newer" \
    -p:FileVersion="$newer" -o "$newer_build/out" -p:IntermediateOutputPath="$newer_build/obj/" >"$newer_build/build.log" 2>&1 &
building=$!
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh >/dev/null
./tools/live-server.sh stop >/dev/null
wait "$building" || { cat "$newer_build/build.log"; echo "couldn't build the newer copy"; building=; exit 1; }
building=
rm -rf "$copy"
cp -r "$installed" "$copy"
cp "$newer_build/out/Jellyfin.Plugin.ServerControlInterface.dll" "$copy/"
python3 - "$copy/meta.json" "$newer" <<'P'
import json, sys
m = json.load(open(sys.argv[1])); m['version'] = sys.argv[2]; m['status'] = 'Superseded'
json.dump(m, open(sys.argv[1], 'w'), indent=2)
P
# Known settings (a 9-minute countdown), which both copies must leave as they are, in a file elsewhere that the settings
# file links to (as a settings file kept on another disk is). A run killed before its EXIT trap (SIGKILL, a closed
# terminal) left the live server's settings in $kept, the settings file a link to this check's or gone: put them back
# first, or the lines below would delete the only copy.
if [ -f "$kept" ] && { [ -L "$settings" ] || [ ! -e "$settings" ]; }; then rm -f "$settings"; mv "$kept" "$settings"; fi
rm -f "$kept"
[ ! -f "$settings" ] || [ -L "$settings" ] || cp -p "$settings" "$kept"
rm -f "$settings"
ln -s "$elsewhere" "$settings"
cat > "$elsewhere" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<PluginConfiguration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
  <ReplaceRestartButton>true</ReplaceRestartButton>
  <ShowRestartCard>true</ShowRestartCard>
  <ReloadWhenBack>true</ReloadWhenBack>
  <CountdownMinutes>9</CountdownMinutes>
  <ViewerMessage>Live check</ViewerMessage>
</PluginConfiguration>
XML
# Started, waited for and signed in to as tools/live-server.sh does (which can't do it here: it would remove the copy).
FFMPEG=$(command -v ffmpeg || true)
nohup "$D/server/jellyfin/jellyfin" --datadir "$D/data" --cachedir "$D/cache" --logdir "$D/log" \
    --webdir "$D/server/jellyfin/jellyfin-web" ${FFMPEG:+--ffmpeg "$FFMPEG"} > "$D/server.log" 2>&1 &
# Up once Jellyfin has said "Startup complete" more times than given (none yet: 0) and answers.
up() {
    local n
    n=$(grep -c "Startup complete" "$D/server.log" 2>/dev/null || true)
    [ "${n:-0}" -gt "${1:-0}" ] && curl -fs -o /dev/null "$BASE/System/Info/Public"
}
for _ in $(seq 1 360); do up && break; sleep 0.5; done
up || { echo "Jellyfin didn't start; see $D/server.log"; exit 1; }
AUTH='MediaBrowser Client="live-two-copies", Device="container", DeviceId="sci-two-copies", Version="1.0"'
token=
for _ in $(seq 1 60); do
    token=$(curl -fs -X POST "$BASE/Users/AuthenticateByName" -H 'Content-Type: application/json' -H "Authorization: $AUTH" \
        -d "{\"Username\":\"admin\",\"Pw\":\"${JELLYFIN_LIVE_PASSWORD:-live-test}\"}" | python3 -c 'import json, sys; print(json.load(sys.stdin)["AccessToken"])' 2>/dev/null) && break
    sleep 0.5
done
[ -n "$token" ] || { echo "FAIL couldn't sign in as admin (with two copies loaded); see $D/server.log"; exit 1; }
H="Authorization: $AUTH, Token=\"$token\""

failed=0
check() { if [ "$2" = true ]; then echo "ok   $1"; else echo "FAIL $1 ($3)"; failed=$((failed + 1)); fi; }
is() { [ "$1" = "$2" ] && echo true || echo false; }

loaded=$(grep -c "Loaded plugin: Server Control Interface" "$D/server.log" || true)
check "Jellyfin loads both copies" "$(is "$loaded" 2)" "$loaded"
aside=$(grep -c "stands aside: Jellyfin runs Server Control Interface" "$D/server.log" || true)
check "one copy stands aside, and says so once" "$(is "$aside" 1)" "$aside"
warning=$(grep "stands aside: Jellyfin runs Server Control Interface" "$D/server.log" | tr -d '"' || true)
check "the warning names the newer copy as the one the next start keeps, and its folder" \
    "$(grep -qF "runs $newer alone" <<<"$warning" && grep -qF "delete the newer copy's folder ($copy)" <<<"$warning" && echo true || echo false)" "$warning"
# Each answer read so that a failure is a FAIL line, not the end of the script (set -e).
tags=$(curl -fs "$BASE/web/index.html" | grep -o 'ServerControlInterface/sci.js' | wc -l || true)
check "the page has one script tag" "$(is "$tags" 1)" "$tags"
pages=$(curl -fs "$BASE/web/ConfigurationPages?enableInMainMenu=true" -H "$H" | python3 -c 'import json, sys; print(",".join(p["Name"] for p in json.load(sys.stdin)))' || true)
check "each page listed once" "$(is "$pages" "Server Control Interface,ServerControlSessions,ServerControlHealth,ServerControlLog,ServerControlUpdates,ServerControlBackups")" "$pages"
for u in ServerControlInterface/Maintenance ServerControlInterface/Status ServerControlInterface/Health ServerControlInterface/Sessions \
    ServerControlInterface/Log/Files ServerControlInterface/Updates ServerControlInterface/Backups ServerControlInterface/sci.js "Plugins/$ID/Configuration" api-docs/openapi.json; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/$u" -H "$H" || true)
    check "$u answers" "$(is "$code" 200)" "$code"
done
check "the settings file is as it was" "$(grep -q '<CountdownMinutes>9</CountdownMinutes>' "$settings" && echo true || echo false)" "$(head -c 300 "$settings")"
countdown=$(curl -fs "$API" -H "$H" | python3 -c 'import json, sys; print(json.load(sys.stdin)["CountdownMinutes"])' || true)
check "Jellyfin's settings API gives the file's settings" "$(is "$countdown" 9)" "$countdown"
errors=$(grep -cE "InvalidCastException|AmbiguousMatchException" "$D/server.log" || true)
check "no serializer or route errors in the log" "$(is "$errors" 0)" "$errors"

# A save through Jellyfin's settings API, as the settings page saves: through the link, the file it points to replaced
# whole (written beside it and moved over, so a save cut off leaves the old one), the link still a link, nothing beside.
inode=$(stat -c %i "$elsewhere")
saved=$(curl -fs "$API" -H "$H" | python3 -c 'import json, sys; c = json.load(sys.stdin); c["CountdownMinutes"] = 11; print(json.dumps(c))' |
    curl -s -o /dev/null -w '%{http_code}' -X POST "$API" -H "$H" -H 'Content-Type: application/json' -d @- || true)
check "a save through Jellyfin's settings API answers 204" "$(is "$saved" 204)" "$saved"
check "the save went through the link and replaced its file whole" "$([ -L "$settings" ] && [ "$(stat -c %i "$elsewhere")" != "$inode" ] && grep -q '<CountdownMinutes>11</CountdownMinutes>' "$elsewhere" && echo true || echo false)" \
    "$(ls -li "$settings" "$elsewhere" 2>&1 | tr '\n' ' ')"
beside=$( (find "$(dirname "$settings")" -maxdepth 1 -name 'Jellyfin.Plugin.ServerControlInterface.xml?*'; find "$D" -maxdepth 1 -name 'sci-settings-elsewhere.xml?*') | wc -l)
check "nothing left beside the settings file or the file it links to" "$(is "$beside" 0)" "$beside"

# What the warning says: the dashboard's Plugins page shows only the copy that runs (the first of the plugin's entries,
# jellyfin-web 12.4's src/apps/dashboard/features/plugins/api/pluginInfo.ts:8-25), and the next start keeps the newer
# copy and deletes the older one's folder (Jellyfin 12.4's
# Emby.Server.Implementations/Plugins/PluginManager.cs:812-850): a plain restart, nothing uninstalled.
shown=$(curl -fs "$BASE/Plugins" -H "$H" | python3 -c 'import json, sys; print(",".join(p["Version"] for p in json.load(sys.stdin) if p["Id"].replace("-", "") == sys.argv[1]))' "${ID//-/}" || true)
check "the dashboard's first entry is the copy that runs (the older)" "$(is "${shown%%,*}" "$version")" "$shown"
mark=$(wc -l < "$D/server.log")
starts=$(grep -c "Startup complete" "$D/server.log" || true)
curl -s -o /dev/null -X POST "$BASE/System/Restart" -H "$H" || true
for _ in $(seq 1 360); do up "$starts" && break; sleep 0.5; done
check "Jellyfin restarts (nothing uninstalled)" "$(up "$starts" && echo true || echo false)" "see $D/server.log"
after=$(tail -n +"$((mark + 1))" "$D/server.log")
loaded=$(grep -c "Loaded plugin: Server Control Interface" <<<"$after" || true)
check "after the restart one copy loads" "$(is "$loaded" 1)" "$loaded"
check "and it is the newer one" "$(grep -q "Loaded plugin: Server Control Interface $newer" <<<"$after" && echo true || echo false)" "$(grep "Loaded plugin: Server Control Interface" <<<"$after" | head -2)"
aside=$(grep -c "stands aside" <<<"$after" || true)
check "nothing stands aside" "$(is "$aside" 0)" "$aside"
check "the older copy's folder is gone, the newer's is there" "$([ ! -e "$installed" ] && [ -d "$copy" ] && echo true || echo false)" "$(ls "$D/data/plugins")"
check "the settings as saved, still through the link" "$([ -L "$settings" ] && grep -q '<CountdownMinutes>11</CountdownMinutes>' "$elsewhere" && echo true || echo false)" "$(head -c 300 "$settings")"
echo
[ "$failed" = 0 ] && echo "all passed" || echo "$failed failed"
exit "$failed"
