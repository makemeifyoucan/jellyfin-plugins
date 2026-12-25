// ================================================================== fix: nowplaying-stop: not reported
//
// Phone layout: when playback stops while Now Playing is open, its "playbackstop" listener throws
// (remotecontrol.js updatePlayerState tests `item !== null`, which is true for undefined, then reads item.Type).
// Events.trigger calls listeners in a plain loop, so the throw also escapes into playbackManager's own stop
// handling, which fired the event: the stopped player stays current, and the now-playing bar comes back showing
// the old item with a play button that does nothing. Now Playing's back step after that line is skipped too.
// Here, listeners of that one event run each on their own; when one failed and none asked to go back, the back
// step Now Playing meant to take is taken. Every other event goes to Jellyfin's own trigger unchanged, and so does
// the stop of another plugin's local player (its own event, or playbackManager's naming it): that plugin guards
// its own, whichever of the two wrapped Events.trigger first. Jellyfin's own players' stops are taken here, remote
// ones' (a cast's) included.
// Checking: a player's stop with nothing next while Now Playing is open in the phone layout is the situation behind
// the bug; every listener getting through it is a clean pass, one failing with a TypeError (item.Type on undefined,
// whatever the browser words it) is the bug. A listener failing anywhere else is still contained, but says nothing
// about this bug. Watching (off): Jellyfin's own trigger runs the event as it is, and that failure is reported (and
// the error goes on as before).

// Now Playing's failure (remotecontrol.js reading item.Type): a TypeError, in the bug's situation.
function nowPlayingFailure(e, situation) {
    return situation && !!e && e.name === 'TypeError';
}

function nowPlayingOpen() {
    return /^#!?\/(queue|nowplaying)\b/i.test(location.hash || '');
}

// Whether a stop is the bug's situation: a player's own stop (playbackManager's carries .player) with nothing next,
// Now Playing open in the phone layout, and no video playing. remotecontrol.js reads item.Type only when no video
// plays (playingAudio): a video's stop (a cast's, say) can't throw there, so it says nothing either way.
// Never throws, and asks playbackManager last: isPlayingVideo() reads streamInfo.mediaType, which throws while
// playbackManager moves to the next item (its own playbackstop, fired after it cleared streamInfo), and a throw
// here, inside that promise chain, stopped the next episode (0.15.0.0 and 0.16.0.0).
function stopSituation(state, list) {
    if (state.player || state.NextMediaType || !list.length || !layoutIs('mobile') || !nowPlayingOpen() ||
        (state.NowPlayingItem && state.NowPlayingItem.MediaType === 'Video')) {
        return false;
    }
    try {
        return !(foundPm && typeof foundPm.isPlayingVideo === 'function' && foundPm.isPlayingVideo());
    } catch (e) {
        return false; // no stream to tell by: not the situation
    }
}

// Whether a stop is another plugin's player's: a local player that isn't one of Jellyfin's, named by
// playbackManager's stop (its .player) or firing its own (obj).
function otherPlayersStop(obj, state) {
    var player = state.player || obj;
    return !!player && !!player.isLocalPlayer && !jellyfinPlayer(player);
}

// The fix closing Now Playing through Jellyfin's router: whether back was asked without a throw (asked, not done:
// jellyfin-web's back is async, router/appRouter.js:58). Its failure, at once or later, is listed: a step the fix
// takes.
function closeNowPlaying(router, back) {
    var failing = function (e) {
        hookFailed('closing Now Playing', e); // still on Now Playing
    };
    try {
        var going = back.call(router);
        if (going && typeof going.then === 'function') {
            going.then(null, failing);
        }
        return true;
    } catch (e) {
        failing(e);
        return false;
    }
}

// The playbackstop handler on the shared Events.trigger wrapper (onTrigger); dispatch() is the trigger it found
// (Jellyfin's own, or another plugin's wrapper of it).
function onStopEvent(obj, args, dispatch) {
    var type = 'playbackstop';
    var list = obj && obj._callbacks && obj._callbacks[type];
    var state = (args && args[0]) || {};
    if (!Array.isArray(list) || otherPlayersStop(obj, state)) {
        return dispatch(); // another plugin's player: untouched, neither contained nor judged
    }
    var situation = stopSituation(state, list);
    if (watching('nowplaying-stop')) {
        try {
            return dispatch();
        } catch (e) {
            if (nowPlayingFailure(e, situation)) {
                evidence('nowplaying-stop', 'bug', message(e));
            }
            throw e;
        }
    }
    var eventArgs = [{ type: type }].concat(args || []);
    var router = window.Emby && window.Emby.Page;
    var back = router && typeof router.back === 'function' ? router.back : null;
    var askedBack = false, failed = null;
    var runListeners = function () {
        list.slice(0).forEach(function (fn) {
            try {
                fn.apply(obj, eventArgs);
            } catch (e) {
                failed = e;
                try {
                    console.error('[Web Client Fixes] a playbackstop listener failed (Jellyfin bug, contained):', e);
                } catch (x) { /* no console */ }
            }
        });
    };
    if (back) {
        whileSwapped(router, 'back', function () {
            return function () {
                askedBack = true;
                return back.apply(this, arguments);
            };
        }, runListeners);
    } else {
        runListeners();
    }
    try { // the listeners have run: nothing from here may throw (onTrigger would run them again)
        if (failed) {
            var next = state.NextMediaType || state.nextMediaType; // a player's state, or playbackManager's stop info
            var leave = !askedBack && !next && back && nowPlayingOpen();
            if (nowPlayingFailure(failed, situation)) {
                evidence('nowplaying-stop', 'bug', message(failed));
            }
            var closed = leave && closeNowPlaying(router, back);
            applied('nowplaying-stop', message(failed) + (closed ? '; asked Jellyfin to close Now Playing' : ''));
        } else if (situation) {
            evidence('nowplaying-stop', 'clean', 'Now Playing got through a stop');
        }
    } catch (e) {
        hookFailed('a playbackstop after its listeners', e); // stay (not onTrigger's 'the event …': run once)
    }
}

FIXES['nowplaying-stop'] = function () {
    // jellyfin-web sets window.Events as it starts
    onTrigger('playbackstop', onStopEvent);
    // found, foundPm says whether a video plays
    withPlaybackManager(noop);
};
