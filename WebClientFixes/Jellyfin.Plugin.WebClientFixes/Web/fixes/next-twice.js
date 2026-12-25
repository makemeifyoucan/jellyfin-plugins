// ================================================================== fix: next-twice: not reported
//
// Every web player: Next pressed twice quickly while songs play moves on by one song, not two. playbackManager's
// nextTrack reads the next item from the queue's place (playbackmanager.js v12.4 line 3216), and that place moves
// only once the item has started (3229 to 3231, from playAfterBitrateDetect after the player's play() has answered),
// so a second nextTrack before that start reads the same item and loads it again. Seen live on 12.4 with no plugin:
// Next twice on the now-playing bar 150 ms apart, and up to 600 ms apart with requests answered 400 ms late. The
// second load also takes next-stop's Stop with it now and then: next-stop holds one play, and here are two.
// Here a Next pressed while a pressed Next's song loads is kept back and counted, and given to Jellyfin once that
// song has started: Jellyfin never has two loads at once, and each nextTrack it gets comes as a song has started.
// 1. A pressed Next's load begins at a nextTrack for one of Jellyfin's own players whose queue playbackManager runs,
//    with a song it started in hand (its stream started and not ended) and the queue's next item a song in another
//    queue entry (not the one playing, as with Repeat One). The call goes on unchanged; the entry, the player and
//    the time are kept.
// 2. A nextTrack for such a player during that load (30 s at most) isn't passed on to Jellyfin: one more is owed.
//    The fixes that stepped into nextTrack after this one (next-stop, early-pause) still see it, as they do without
//    this fix: a Next is an ask to play to them, kept back or not.
// 3. When that entry starts in that player (playbackstart, the queue's place at the entry) and the player isn't
//    paused (a Pause pressed since: early-pause's, or the user's), nextTrack is called once, a microtask after the
//    start is announced (onPlaybackStarted has returned, 3398; no timer, so with the page hidden too). That call
//    is a pressed Next as any (rule 1), and what is still owed goes with its load. Jellyfin stops the song passed
//    over as that call's play begins (onPlaybackChanging, 2646): 2 to 13 ms after its start, seen live.
// 4. The load and what is owed are forgotten at playbackManager's play, previousTrack, setCurrentPlaylistItem or
//    stop, at playbackcancelled or playbackerror, at a playbackstop naming no next item, and at any other start.
// A play of the load's player that fails forgets them too: Jellyfin announces it as a start all the same (2774 to
// 2777) and handles the failure 100 ms later (2778 to 2783), and a Next carried out meanwhile would run into that.
// Two Nexts are owed at most (NEXTS_OWED_AT_MOST): a further one during the load is dropped. A key held down sends
// many: jellyfin-web calls nextTrack at each repeat of a Next key (keyboardNavigation.js 248, inputManager.js 125
// to 130), and the browser clicks a focused Next button at each repeat of Enter (seen in Chromium). Without the
// limit, playback would go on by all of them after the key's release; with it, by two at most (each load's start
// carries one out, and the repeats during the next load top the count up again). Its cost: a fourth press and any
// later one during a single load is lost.
// Left alone: a nextTrack while the player's stream has ended, which is Jellyfin's own after a song's end (3599;
// the mark, 3569), though a Next pressed in that gap looks the same and still loads the coming song twice; videos
// (jellyfin-web calls nextTrack for them itself: upnextdialog.js 112, mediaSegmentManager.ts 55); a SyncPlay group;
// another plugin's player; a player with a queue of its own.
// After an upgrade, at rule 2: the queue's next entry still the one loading is the bug; the queue's place already
// at the loading entry, and another entry next, is Jellyfin having moved the place at the press (clean). A Jellyfin
// that fixes this another way reads as the bug: retired by a plugin release then (FixedIn).
var nextLoad = null; // the pressed Next whose song loads: { entry, player, at }
var nextsOwed = 0; // the Nexts kept back during it
var NEXT_LOAD_LASTS = 30000;
var NEXTS_OWED_AT_MOST = 2;

function forgetNexts() {
    nextLoad = null;
    nextsOwed = 0;
}

function isSong(item) {
    return !!item && item.MediaType === 'Audio';
}

// Rules 1 and 2, at a nextTrack naming player or none: whether it is kept back.
function nextTwiceAsk(pm, player) {
    var p = player || pm.getCurrentPlayer(), stream = p && p.streamInfo;
    if (pm.syncPlayEnabled || !queuedPlayer(p) || streamEnded(p)) {
        return false;
    }
    var queue = pm._playQueueManager, info = queue.getNextItemInfo(), next = info && info.item;
    var place = queue.getCurrentPlaylistItemId();
    if (nextLoad && Date.now() - nextLoad.at < NEXT_LOAD_LASTS) {
        if (next && next.PlaylistItemId === nextLoad.entry) {
            var kept = bug('next-twice', 'a Next while the next song loaded would have loaded that song again');
            if (kept && nextsOwed < NEXTS_OWED_AT_MOST) {
                nextsOwed++;
            }
            return kept;
        }
        if (next && place === nextLoad.entry) {
            evidence('next-twice', 'clean', 'a Next while the next song loaded found the queue already moved on');
        }
    }
    forgetNexts();
    if (stream && stream.started && isSong(stream.item) && isSong(next) && next.PlaylistItemId !== place) {
        nextLoad = { entry: next.PlaylistItemId, player: p, at: Date.now() };
    }
    return false;
}

// Rule 3, at each playbackstart.
function nextTwiceStart(pm, player) {
    var load = nextLoad, owed = nextsOwed;
    forgetNexts();
    if (!load || !owed || player !== load.player || pm._playQueueManager.getCurrentPlaylistItemId() !== load.entry || player.paused()) {
        return;
    }
    Promise.resolve().then(function () {
        attempt('playbackManager.nextTrack', function () {
            pm.nextTrack(player);
            applied('next-twice', 'went on by a Next pressed while the song before was loading');
            if (nextLoad) {
                nextsOwed = owed - 1; // with that Next's load
            }
        }, []);
    });
}

// A play of the load's player failing: nothing owed is carried out at the start Jellyfin announces for it. This
// answer comes before Jellyfin's own, added to the same promise later.
function nextTwicePlay(streamInfo, play, player) {
    var result = play();
    if (result && typeof result.then === 'function') {
        result.then(null, function () {
            if (nextLoad && nextLoad.player === player) {
                forgetNexts();
            }
        });
    }
    return result;
}

function hookNextTwice(pm) {
    chainMethod(pm, 'nextTrack', function (method) {
        return function (player) {
            var kept = false;
            try { // not attempt(): one less call at each Next
                kept = nextTwiceAsk(pm, player);
            } catch (e) {
                hookFailed('playbackManager.nextTrack', e); // the Next goes on all the same
            }
            return kept ? undefined : method.apply(this, arguments);
        };
    });
    ['play', 'previousTrack', 'setCurrentPlaylistItem', 'stop'].forEach(function (name) {
        beforeMethod(pm, name, forgetNexts);
    });
    onPlaybackEvent(pm, 'playbackstart', function (e, player) {
        nextTwiceStart(pm, player);
    });
    ['playbackcancelled', 'playbackerror'].forEach(function (type) {
        onPlaybackEvent(pm, type, forgetNexts);
    });
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        if (!info || !info.nextItem) {
            forgetNexts();
        }
    });
}

FIXES['next-twice'] = function () {
    withPlaybackManager(hookNextTwice);
    onEachPlayer(function (player) {
        if (queuedPlayer(player)) {
            onPlay(player, '__wcfNextTwicePlay', nextTwicePlay);
        }
    });
};
