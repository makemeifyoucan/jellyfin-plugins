// ================================================================== fix: stale-player: jellyfin-web #8900
//
// Android app: starting a video while audio plays makes playbackManager stop the audio player with its "stopped"
// event unbound, so the audio player stays _currentPlayer with nothing loaded (the video runs in the app's own
// player, which never becomes current). The next play throws in onPlaybackChanging
// (currentItem(activePlayer).ServerId on null), playInternal's catch-all swallows it, and nothing resets the
// state: no audio or video plays until the app restarts. One of Jellyfin's own local players that is current with
// nothing loaded is that leftover. It forms in one place: onPlaybackChanging (whichever way the play came:
// playbackManager.play, nextTrack, the queue) stops the player for the new item, clears the stream it held, and
// announces the stop naming that item. Switched on, the fix lets it go right there, at a stop that leaves one of these
// players current with nothing loaded for an item of a media type it doesn't play (canPlayMediaType: the audio
// player, for a video), and counts it once that change is over (landed, or another play begun) with no player
// current and no stop of that player's since. Where the new item's player becomes current as it plays (the app set to
// Jellyfin's web player), the let go only came a moment early, and isn't counted; a change to an item the same player
// plays never qualifies. Where playbackManager gives up on the new item (cancelPlayback: the server refused it, say),
// Jellyfin would have let go by itself, and found none current: the player change it would have announced
// (playerchange, which the media session and the now-playing bar follow) is announced, and nothing counted. A leftover formed some other way (a video player's, for a video the app's player takes), or
// before the fix found playbackManager, is cleared before every play, and once it has sat idle 3 s, looked at when
// playbackManager announces a stop and when the app comes back to the front: no timer runs between. Another plugin's
// player left current with nothing loaded is left for that plugin to let go, by the fix's choice (the rules would
// allow dropping one in some cases): neither cleared nor judged.
// Every change of item looks the same for a moment: playbackManager stops the old item (onPlaybackChanging sets its
// streamInfo to null and announces the stop) and sets the new one only once the server has answered (getItem,
// PlaybackInfo), so while a play is under way the looks judge and clear nothing: from playbackManager.play until the
// promise it returns settles (it settles once the new item is set, or the play failed), and from a stop that names a
// next item (nextTrack and the queue go round play()) until playbackManager announces playbackstart,
// playbackcancelled or playbackerror; 15 s at most either way. The bug's own play (a video handed to the app's
// player) settles with the leftover in place, so it is looked at then.
// Checking: a video started while audio played in Jellyfin's own player is the situation behind the bug. Six seconds
// on (or once that play has settled), the audio player having let go (it isn't current any more) is a clean pass;
// still current with nothing loaded is the bug. Watching (off): only that leftover is cleared, once seen, which is
// all this fix ever does; it just gets reported as well. Neither lets go at the stop: that would hide whether
// Jellyfin lets go by itself.
var PLAY_SETTLES = 15000; // a play under way longer than this no longer holds the judgement back
var staleSince = 0, staleRepairs = 0, staleCheck = null;
var staleLetGo = null; // switched on: the player let go at onPlaybackChanging's stop, until that change is over
var playsUnderWay = [], changeUnderWay = 0; // the start of each play() not settled yet; of a change of item announced

// Whether a play is under way (see above), forgetting those past PLAY_SETTLES.
function playUnderWay() {
    var now = Date.now();
    playsUnderWay = playsUnderWay.filter(function (at) { return now - at < PLAY_SETTLES; });
    if (changeUnderWay && now - changeUnderWay >= PLAY_SETTLES) {
        changeUnderWay = 0;
    }
    return playsUnderWay.length > 0 || changeUnderWay > 0;
}

// A play under way has landed (or given up): what it left is looked at now.
function playLanded() {
    if (lookTimer) {
        clearTimeout(lookTimer);
        lookTimer = null;
    }
    lookForLeftover();
    checkStaleOutcome();
    countStaleLetGo();
}

function isStale(pm) {
    try {
        var cur = pm && pm._currentPlayer;
        return !!(jellyfinPlayer(cur) && !pm.currentItem(cur));
    } catch (e) {
        return false;
    }
}

function playerLabel(player) {
    return player.name || player.id || 'player';
}

function clearLeftover(pm, why) {
    if (!isStale(pm)) {
        return false;
    }
    var what = why + ' (' + playerLabel(pm._currentPlayer) + ')';
    evidence('stale-player', 'bug', what);
    pm._currentPlayer = null;
    staleRepairs++;
    applied('stale-player', what);
    return true;
}

// playbackManager's playbackstop naming a next item (onPlaybackChanging's, the one that leaves the leftover): the
// player it names, current with nothing loaded, let go if it doesn't play that item's media type.
function stoppedForAnother(pm, info) {
    var player = info.player;
    try {
        if (!info.nextMediaType || pm._currentPlayer !== player || !isStale(pm) || player.canPlayMediaType(info.nextMediaType)) {
            return;
        }
    } catch (e) {
        return; // nothing to tell by: left to the looks
    }
    pm._currentPlayer = null;
    staleLetGo = player;
}

// playbackManager gave up on the new item (cancelPlayback) after a let go at the stop: the change announced as
// removeCurrentPlayer would have (see above), not counted. The let go left playbackManager holding that player's
// target (currentTargetInfo), for which it stays silent when the player becomes current again (triggerPlayerChange,
// playbackmanager.js v12.4 lines 67-77): with this change announced and that one not, the next song would play with
// no now-playing bar and no notification. setActivePlayer('localplayer') with no player current clears the target
// and announces nothing (lines 805-812).
function cancelledAfterLetGo(pm) {
    var player = staleLetGo;
    if (!player || pm._currentPlayer) {
        return;
    }
    staleLetGo = null;
    try {
        pm.setActivePlayer('localplayer');
        window.Events.trigger(pm, 'playerchange', [null, null, player]);
    } catch (e) { /* announced as far as it got */ }
}

// Counts the let go at the stop (see above) once its change is over: landed (no play under way), or (over) another
// play begun.
function countStaleLetGo(over) {
    var player = staleLetGo;
    if (!player || (!over && playUnderWay())) {
        return;
    }
    staleLetGo = null;
    if (!foundPm._currentPlayer) {
        applied('stale-player', 'stopped for another player (' + playerLabel(player) + ')');
    }
}

function audioPlaying(pm) {
    try {
        var cur = pm._currentPlayer, item = jellyfinPlayer(cur) && pm.currentItem(cur);
        return item && item.MediaType === 'Audio' ? cur : null;
    } catch (e) {
        return null;
    }
}

function noteInterruption(pm, options) {
    var player = audioPlaying(pm);
    if (!player) {
        return;
    }
    var first = options && options.items && options.items[0];
    staleCheck = { pm: pm, player: player, at: Date.now(), repairs: staleRepairs, video: !!(first && first.MediaType === 'Video') };
    setTimeout(checkStaleOutcome, 6100);
}

function checkStaleOutcome() {
    var c = staleCheck;
    if (!c || Date.now() - c.at < 6000 || playUnderWay()) {
        return; // too early, or a play still under way: looked at again once it has landed
    }
    staleCheck = null;
    if (staleRepairs !== c.repairs) {
        return; // the leftover was seen (and reported)
    }
    if (c.pm._currentPlayer === c.player && isStale(c.pm)) {
        clearLeftover(c.pm, 'after a video');
    } else if (c.video && (!c.pm._currentPlayer || c.pm._currentPlayer === window.ExoPlayer)) {
        // Let go with nothing local current: the app's own player took the video, as in the bug's situation. The web
        // or an external player becoming current (the app's other video player choices) tells nothing either way.
        evidence('stale-player', 'clean', 'the audio player let go when a video started');
    }
}

// One look once a play under way can no longer hold the judgement back (if nothing else looked before).
function capPlay() {
    setTimeout(function () {
        if (!playUnderWay()) {
            playLanded();
        }
    }, PLAY_SETTLES + 100);
}

function hookStalePlayer(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            if (checking('stale-player')) {
                noteInterruption(pm, options);
            }
            countStaleLetGo(true);
            if (!playUnderWay()) {
                clearLeftover(pm, 'before play'); // during another play, its change of item is what looks like one
            }
            var at = Date.now(), self = this, args = arguments;
            playsUnderWay.push(at);
            var settled = function () {
                var i = playsUnderWay.indexOf(at);
                if (i < 0) {
                    return; // forgotten already (past PLAY_SETTLES): looked at then
                }
                playsUnderWay.splice(i, 1);
                if (changeUnderWay >= at) {
                    changeUnderWay = 0; // the change of item this play announced: it has landed with it
                }
                playLanded();
            };
            capPlay();
            return afterSettling(function () {
                return play.apply(self, args);
            }, settled);
        };
    });
    // The leftover forms when playbackManager stops the audio player for the video (onPlaybackChanging, after its
    // asynchronous bitrate detection), and it announces that stop: let go then (switched on), or look. Played by id,
    // the item wasn't at hand in play(): the stop also says what plays next. A stop that names a next item starts a
    // change of item.
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        if (staleCheck && info && info.player === staleCheck.player && info.nextMediaType === 'Video') {
            staleCheck.video = true;
        }
        if (info && info.nextItem) {
            changeUnderWay = Date.now();
            capPlay();
            if (fixing('stale-player')) {
                stoppedForAnother(pm, info);
            }
        } else if (info && info.player === staleLetGo) {
            staleLetGo = null; // Jellyfin stopped it (a Stop meanwhile, say), which lets go by itself: not counted
        }
        lookForLeftover();
    });
    // The new item started, or playbackManager gave up on it (cancelPlayback, onPlaybackError).
    ['playbackstart', 'playbackcancelled', 'playbackerror'].forEach(function (type) {
        onPlaybackEvent(pm, type, function () {
            if (type === 'playbackcancelled') {
                cancelledAfterLetGo(pm);
            }
            if (changeUnderWay) {
                changeUnderWay = 0;
                playLanded();
            }
        });
    });
    lookForLeftover(); // one already there
}

// A leftover is cleared once it has sat 3 s with no media loaded and no play under way: seen now, then looked at
// again 3 s on (a few timers per look, none in between; a play landing looks again).
var lookTimer = null;

function lookForLeftover() {
    if (!lookTimer) {
        lookTimer = setTimeout(idleLook, 500);
    }
}

function idleLook() {
    lookTimer = null;
    var pm = foundPm;
    if (!pm || anyMedia(hasSource) || !isStale(pm) || playUnderWay()) {
        staleSince = 0;
        return;
    }
    var now = Date.now();
    staleSince = staleSince || now;
    var left = 3000 - (now - staleSince);
    if (left > 0) {
        lookTimer = setTimeout(idleLook, left);
        return;
    }
    staleSince = 0;
    clearLeftover(pm, 'idle');
}

FIXES['stale-player'] = function () {
    // The Android app only: browsers don't have this bug (their video player becomes current and is removed normally).
    if (androidApp()) {
        withPlaybackManager(hookStalePlayer);
        onVisible(lookForLeftover); // back from the app's own video player
    }
};
