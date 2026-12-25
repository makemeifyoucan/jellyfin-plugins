// ================================================================== fix: cast-rejoin: jellyfin-android #459
//
// Android app with a Chromecast: soon after something starts playing on it, the playing bar goes away and Remote
// Control closes, so it can't be controlled from the app any more, and a skip right then can start it over. Each
// time the receiver starts playing (its PLAYING event: also after a pause, or buffering) it reports
// 'playbackstart', and jellyfin-web's handler for it runs initializeCastPlayer() again (plugin.js
// initializeChromecast). In the app, chrome.cast is the app's own bridge (assets/native/chrome.cast.js;
// ChromecastConnection.initialize), which answers initialize() by handing the session it is casting to to the
// session listener once more, as a new Session object. jellyfin-web takes that for a new connection
// (sessionListener, onSessionConnected): its 'connect' handler clears lastPlayerData (the position reads NaN until
// the next progress report, and a seek meanwhile goes out as 0:00) and makes the Chromecast the active player
// again, and it sends Identify, which the receiver, while playing, answers with 'playbackstop'
// (CommandHandler.IdentifyHandler: how it hands a new sender the volume). jellyfin-web then hides the playing bar,
// closes Remote Control, resets the media session and forgets the position. Here, a reconnect to the session
// already connected (its sessionId, while the cast player is still connected) still runs onSessionConnected, which
// puts Jellyfin's listeners on the new Session object (the bridge hands everything to the newest one), but its
// 'connect' event and its Identify are held back: nothing has changed. A seek to an unknown position (NaN) is
// dropped instead of sent as 0:00. Only in the Android app, where the reconnects are reported.
// Checking: a reconnect to the session already connected is the situation; Jellyfin announcing it as a connection
// ('connect') or sending Identify is the bug (held back, as the fix always does), doing neither (onSessionConnected
// returning, not failing on the way) a clean pass. The receiver starting to play with no reconnect within 10 s is a
// clean pass too (Jellyfin no longer sets up again). Watching (off): a reconnect runs as Jellyfin's until it is
// announced as a connection, which is reported, and held back from then on.
var REJOIN_WAIT = 10000;
var rejoining = null; // while onSessionConnected runs for a reconnect: { cast, seen, held }
var rejoinLook = null;

// A step Jellyfin takes for a reconnect ('connect' or Identify), reported once: whether it is held back.
function rejoinStep(what) {
    var r = rejoining;
    if (!r.seen) {
        r.seen = true;
        evidence('cast-rejoin', 'bug', 'Jellyfin took the app\'s reconnect to the Chromecast it was casting to for a new connection (' + what + ')');
    }
    if (!repairing('cast-rejoin')) {
        return false;
    }
    r.held.push(what);
    return true;
}

// The 'connect' handler on the shared Events.trigger wrapper (onTrigger): a reconnect's is held back.
function onCastConnect(obj, args, dispatch) {
    if (rejoining && obj === rejoining.cast && rejoinStep('connect')) {
        return undefined;
    }
    return dispatch();
}

// Jellyfin's onSessionConnected for a reconnect, with its Identify (and, through onCastConnect, its 'connect') held
// back once seen. Neither seen by the time it returns is a clean pass; not when it failed before getting to them.
function rejoinSession(cast, connect, args) {
    clearTimeout(rejoinLook);
    rejoinLook = null;
    var r = rejoining = { cast: cast, seen: false, held: [] }, finished = false;
    try {
        var result = whileSwapped(cast, 'sendMessage', function (send) {
            return function (msg) {
                if (msg && msg.command === 'Identify' && rejoinStep('Identify')) {
                    return Promise.resolve();
                }
                return send.apply(this, arguments);
            };
        }, function () {
            return connect.apply(cast, args);
        });
        finished = true;
        return result;
    } finally {
        rejoining = null;
        if (r.held.length) {
            applied('cast-rejoin', 'kept the casting controls when the app reconnected to the Chromecast it was casting to (held back Jellyfin\'s ' + r.held.join(' and ') + ')');
        } else if (!r.seen && finished) {
            evidence('cast-rejoin', 'clean', 'Jellyfin took the app\'s reconnect to the Chromecast it was casting to as the same connection');
        }
    }
}

function hookCastRejoin(player, cast) {
    if (!cast.__wcfRejoin && typeof cast.onSessionConnected === 'function') {
        cast.__wcfRejoin = true;
        var connect = cast.onSessionConnected, lastId = null;
        cast.onSessionConnected = keepMarks(function (session) {
            var id = (session && session.sessionId) || null, again = !!id && id === lastId && this.deviceState === CAST_ACTIVE;
            lastId = id;
            return again ? rejoinSession(this, connect, arguments) : connect.apply(this, arguments);
        }, connect);
        // The receiver started playing, while checking: no reconnect 10 s later, still in the session the cast player
        // was last handed, is a clean pass (one clears this look; a cast stopped and a new one started meanwhile
        // says nothing).
        if (checking('cast-rejoin')) {
            onPlaybackEvent(cast, 'playbackstart', function () {
                if (!checking('cast-rejoin') || rejoinLook || cast.deviceState !== CAST_ACTIVE) {
                    return;
                }
                var startedIn = lastId;
                rejoinLook = setTimeout(function () {
                    rejoinLook = null;
                    if (cast.deviceState === CAST_ACTIVE && lastId === startedIn) {
                        evidence('cast-rejoin', 'clean', 'the app didn\'t reconnect to the Chromecast when it started playing');
                    }
                }, REJOIN_WAIT);
            });
        }
    }
    if (!player.__wcfSeek && typeof player.seek === 'function') {
        player.__wcfSeek = true;
        var seek = player.seek;
        // An unknown position goes out as JSON's null, which the receiver seeks to: 0:00.
        player.seek = keepMarks(function (position) {
            if (repairing('cast-rejoin') && isNaN(parseInt(position, 10))) {
                applied('cast-rejoin', 'dropped a seek to an unknown position, which the Chromecast would take as 0:00');
                return undefined;
            }
            return seek.apply(this, arguments);
        }, seek);
    }
}

FIXES['cast-rejoin'] = function () {
    if (androidApp()) {
        onTrigger('connect', onCastConnect);
        withCastPlayer(hookCastRejoin);
    }
};
