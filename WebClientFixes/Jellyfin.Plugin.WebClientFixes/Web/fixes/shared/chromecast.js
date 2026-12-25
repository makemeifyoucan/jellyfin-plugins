// ================================================================== shared: the Chromecast player
// jellyfin-web's Chromecast player (plugins/chromecastPlayer/plugin.js), where Jellyfin loads it (Chromium browsers,
// the Android app). Not a global: it announces each CastPlayer it makes (one for each sign-in) with a
// 'chromecastloaded' event on document, whose detail.player is the ChromecastPlayer that playbackManager knows and
// its _castPlayer the CastPlayer holding the session; Jellyfin's own handlers are added just after. fn(player,
// castPlayer) runs for each, so a fix marks what it has hooked.
var castFns = null;
var CAST_ACTIVE = 1; // a CastPlayer's deviceState while its session is connected (DEVICE_STATE.ACTIVE)

function withCastPlayer(fn) {
    if (!castFns) {
        castFns = [];
        document.addEventListener('chromecastloaded', function (e) {
            var player = e && e.detail && e.detail.player, cast = player && player._castPlayer;
            if (!cast || typeof cast !== 'object') {
                return;
            }
            W.found.castPlayer = true;
            callEach(castFns, [player, cast], 'the Chromecast player');
        });
    }
    castFns.push(fn);
}
