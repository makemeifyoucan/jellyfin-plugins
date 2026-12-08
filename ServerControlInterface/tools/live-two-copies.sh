#!/bin/bash
# Two copies of the plugin in one real Jellyfin, as after an older version is installed over a newer one: Jellyfin 12.4
# keeps the newer one superseded, then loads both at every start. Starts Jellyfin with this build, adds a second copy of
# it that says it is newer (the build's version, its last part one higher) and superseded, restarts, and checks that one copy acts and the other stands aside:
# one script tag, each page listed once, the plugin's API and Jellyfin's API docs answering, the settings file whole.
#   ./build.sh --plugin ServerControlInterface
#   ServerControlInterface/tools/live-two-copies.sh      (starts and stops the server itself)
set -euo pipefail
cd "$(dirname "$0")/../.."
D=${JELLYFIN_LIVE_DIR:-/tmp/jellyfin-live}
BASE=http://127.0.0.1:8096
version=$(sed -n 's/^version: *"\(.*\)"/\1/p' ServerControlInterface/build.yaml)
[ -n "$version" ] || { echo "couldn't read the version from ServerControlInterface/build.yaml"; exit 1; }
newer="${version%.*}.$(( ${version##*.} + 1 ))"
installed="$D/data/plugins/servercontrolinterface_$version"
copy="$D/data/plugins/servercontrolinterface_$newer"
# However it ends: the server stopped and the second copy removed, so the next live check runs with one.
trap './tools/live-server.sh stop >/dev/null; rm -rf "$copy"' EXIT
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh >/dev/null
./tools/live-server.sh stop >/dev/null
rm -rf "$copy"
cp -r "$installed" "$copy"
python3 - "$copy/meta.json" "$newer" <<'P'
import json, sys
m = json.load(open(sys.argv[1])); m['version'] = sys.argv[2]; m['status'] = 'Superseded'
json.dump(m, open(sys.argv[1], 'w'), indent=2)
P
settings="$D/data/plugins/configurations/Jellyfin.Plugin.ServerControlInterface.xml"
# Known settings (a 9-minute countdown), which both copies must leave as they are.
cat > "$settings" <<'XML'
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
up() { grep -q "Startup complete" "$D/server.log" 2>/dev/null && curl -fs -o /dev/null "$BASE/System/Info/Public"; }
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
# Each answer read so that a failure is a FAIL line, not the end of the script (set -e).
tags=$(curl -fs "$BASE/web/index.html" | grep -o 'ServerControlInterface/sci.js' | wc -l || true)
check "the page has one script tag" "$(is "$tags" 1)" "$tags"
pages=$(curl -fs "$BASE/web/ConfigurationPages?enableInMainMenu=true" -H "$H" | python3 -c 'import json, sys; print(",".join(p["Name"] for p in json.load(sys.stdin)))' || true)
check "each page listed once" "$(is "$pages" "Server Control Interface,ServerControlSessions,ServerControlHealth,ServerControlLog")" "$pages"
for u in ServerControlInterface/Maintenance ServerControlInterface/Status ServerControlInterface/Health ServerControlInterface/Sessions \
    ServerControlInterface/Log/Files ServerControlInterface/sci.js "Plugins/cbf53e64-2d62-4883-9b0c-d1e8e0991e94/Configuration" api-docs/openapi.json; do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/$u" -H "$H" || true)
    check "$u answers" "$(is "$code" 200)" "$code"
done
check "the settings file is as it was" "$(grep -q '<CountdownMinutes>9</CountdownMinutes>' "$settings" && echo true || echo false)" "$(head -c 300 "$settings")"
countdown=$(curl -fs "$BASE/Plugins/cbf53e64-2d62-4883-9b0c-d1e8e0991e94/Configuration" -H "$H" | python3 -c 'import json, sys; print(json.load(sys.stdin)["CountdownMinutes"])' || true)
check "Jellyfin's settings API gives the file's settings" "$(is "$countdown" 9)" "$countdown"
errors=$(grep -cE "InvalidCastException|AmbiguousMatchException" "$D/server.log" || true)
check "no serializer or route errors in the log" "$(is "$errors" 0)" "$errors"
echo
[ "$failed" = 0 ] && echo "all passed" || echo "$failed failed"
exit "$failed"
