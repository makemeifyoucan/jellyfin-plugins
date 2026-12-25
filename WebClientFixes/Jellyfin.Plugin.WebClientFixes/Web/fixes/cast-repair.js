// ================================================================== fix: cast-repair: jellyfin-android #1842, jellyfin-web #35
//
// Chromecast, from Chrome, Edge and the other Chromium browsers and from the Android app: after Disconnect in the
// cast menu, picking the Chromecast again does nothing, until a reload (or restarting the app) takes it back by
// itself. Disconnect ends a remote player's session only when the player lists 'EndSession' among its commands
// (playerSelectionMenu.js disconnectFromPlayer, and the toolbar's RemotePlayActiveMenu.tsx the same), which the
// Chromecast (getCurrentTargetInfo) doesn't: Disconnect only makes this device's player the active one again, and the
// cast session stays connected, whatever plays on it playing on. Picking the Chromecast asks it to pair
// (playbackManager.trySetActivePlayer, ChromecastPlayer.tryPair), which refuses whenever its session is connected
// (deviceState ACTIVE): 'tryPair failed', and nothing happens. A session that ended without the cast player hearing
// of it is refused the same way. Here, that refusal, while the Chromecast isn't the active player, is answered
// instead: a session still connected is taken back (the pairing succeeds at once, as the reload's auto-join would,
// and the playing bar gets the state the cast player kept up to date meanwhile); one no longer connected is cleared
// as Jellyfin clears an ended one (sessionUpdateListener(false)), and a Chromecast is asked for again. Where Jellyfin
// loads its Chromecast player (withCastPlayer).
// Checking: picking the Chromecast while another player is active and its session from before is still set is the
// situation; Jellyfin refusing without asking for a Chromecast (launchApp) is the bug (and answered, as the fix
// always does); pairing it, or asking for one, is a clean pass. Watching (off): the refusal is reported, and that
// pick answered.
// Chrome's chrome.cast.Session and the app's bridge both say 'connected' while it is.
function castSessionAlive(cast) {
    var session = cast.session;
    return !!session && (session.status === undefined || session.status === 'connected');
}

// Once playbackManager has made the Chromecast the active player again (as the pairing succeeds), its last state goes
// out as Jellyfin's cast player announces a connection's first one (getPlayerStateInternal with lastPlayerData
// cleared sends 'statechange'), so the playing bar and Remote Control show what plays.
function castTakenBack(player) {
    setTimeout(function () {
        var last = player.lastPlayerData;
        if (foundPm.getCurrentPlayer() === player && last && last.NowPlayingItem && typeof player.getPlayerStateInternal === 'function') {
            player.lastPlayerData = null;
            player.getPlayerStateInternal(last);
        }
    }, 0);
}

// Jellyfin refused: the pairing as it should have gone.
function repairPair(player, cast, pair, args, refusal) {
    if (castSessionAlive(cast)) {
        castTakenBack(player);
        applied('cast-repair', 'took the Chromecast back as the player: its session from before was still connected');
        return Promise.resolve();
    }
    if (typeof cast.sessionUpdateListener !== 'function') {
        return Promise.reject(refusal);
    }
    cast.sessionUpdateListener(false);
    applied('cast-repair', 'cleared a Chromecast session that had ended, and asked for a Chromecast again');
    return pair.apply(player, args);
}

function hookCastRepair(player) {
    if (player.__wcfRepair || typeof player.tryPair !== 'function') {
        return;
    }
    player.__wcfRepair = true;
    var pair = player.tryPair;
    player.tryPair = keepMarks(function () {
        var self = this, args = arguments, cast = this._castPlayer;
        if (!cast || cast.deviceState !== CAST_ACTIVE || !foundPm || foundPm.getCurrentPlayer() === this) {
            // no session from before, or the Chromecast is the player already: not this bug's
            return pair.apply(this, args);
        }
        var asked = false;
        var result = whileSwapped(cast, 'launchApp', function (launch) {
            return function () {
                asked = true;
                return launch.apply(this, arguments);
            };
        }, function () {
            return pair.apply(self, args);
        });
        if (asked || !result || typeof result.then !== 'function') {
            evidence('cast-repair', 'clean', 'Jellyfin asked for a Chromecast with its session from before still set');
            return result;
        }
        return result.then(function (value) {
            evidence('cast-repair', 'clean', 'Jellyfin paired the Chromecast with its session from before still set');
            return value;
        }, function (e) {
            if (!bug('cast-repair', 'Jellyfin refused to pair the Chromecast while its session from before was ' + (castSessionAlive(cast) ? 'still connected' : 'no longer connected'))) {
                throw e;
            }
            return repairPair(self, cast, pair, args, e);
        });
    }, pair);
}

FIXES['cast-repair'] = function () {
    // found, foundPm says whether the Chromecast is the active player
    withPlaybackManager(noop);
    withCastPlayer(hookCastRepair);
};
