// ================================================================== fix: next-twice: not reported
//
// Every web player: Next, or Previous, pressed twice quickly while songs play moves by one song, not two.
// playbackManager's nextTrack and previousTrack count from the queue's place (playbackmanager.js v12.4 lines 3216 and
// 3241), and that place moves only once the item has started (3229 to 3231 and 3257 to 3259, from
// playAfterBitrateDetect after the player's play() has answered), so a second press before that start reads the same
// item and loads it again. Seen live on 12.4 with no plugin: two presses 150 ms apart, and up to 600 ms apart with
// requests answered 400 ms late. Next then Previous ends a song before the one that played, the other way round one
// after it. The second load also takes next-stop's Stop with it now and then: next-stop holds one play, and here are
// two.
// Here a press while a pressed one's song loads is kept back and counted, and given to Jellyfin once that song has
// started: Jellyfin never has two loads at once, and each call it gets comes as a song has started. (Media3's
// ExoPlayerImpl and librespot's spirc move their place at the press, and the next press counts from there; here the
// place is Jellyfin's, so the fix counts beside it.)
// 1. A load begins at a nextTrack, previousTrack or setCurrentPlaylistItem (an entry picked in the queue) while one of
//    Jellyfin's own players whose queue playbackManager runs is current, or such a load under way, with another queue
//    entry to go to that is a song for one of Jellyfin's (not the one playing, as with Repeat One). Not at a Next of
//    Jellyfin's own that comes once the song pressed for meanwhile plays: that one loads nothing (skipped-load). The
//    call goes on unchanged; the entry, the place it is asked from, the entry's player and the time are kept.
// 2. A Next or Previous during that load (30 s at most, but for what server-wait holds), for such a player or, as it
//    may have been let go (skipped-load), for none, isn't passed on to Jellyfin: it is counted in what is owed, Next
//    one way and Previous the other, never past either end of the queue. The fixes that stepped into these two after
//    this one (next-stop, early-pause) still see it, as they do without this fix: a press is an ask to play to them,
//    kept back or not.
// 3. When that entry starts in that player (playbackstart, the queue's place at the entry) and the player isn't
//    paused, nextTrack or previousTrack is called once, a microtask after the start is announced (onPlaybackStarted
//    has returned, 3398; no timer, so with the page hidden too). That call is a pressed one as any (rule 1), and what
//    is still owed goes with its load. Jellyfin stops the song passed over as that call's play begins
//    (onPlaybackChanging, 2646): 2 to 13 ms after its start, seen live. Paused by early-pause, for a Pause pressed
//    meanwhile: the same, and the last song comes paused. Paused otherwise, what is owed is dropped.
// 4. The load and what is owed are forgotten at playbackManager's play or stop, at a Next, Previous or pick that is
//    passed on (a load of its own, or none), at playbackcancelled or playbackerror, at a playbackstop naming no next
//    item, and at any other start. So is what is owed when that entry has left the queue by its start: Jellyfin has no
//    place to go on from then, and a Next goes to the queue's first (getNextItemInfo). With Repeat All that is right
//    after the last one.
// 5. As a song ends by itself, Jellyfin goes on with a nextTrack of its own (3599; told from a press by ownNext,
//    play-numbers.js). That is a load too, and the first Next pressed during it asks for the song already on its way:
//    dropped, not owed. Pressed before Jellyfin's own has come, the press is the load and Jellyfin's own is dropped. A
//    Previous during Jellyfin's own goes on to Jellyfin, a load of its own in its place (skipped-load).
// 6. The Previous buttons of the now-playing bar and the queue's page call previousTrack once for two quick clicks on
//    a song's (at dblclick) and not at all for a third (nowPlayingBar.js 181-209, remotecontrol.js 746-774): seen live,
//    four clicks went back two songs. And while a song loads they may take the song before back to its start instead
//    (5 s into it, or first in the queue), or count a second click twice (nothing in the player). So a third click, and
//    any while a pressed one's song loads, is one Previous here, whatever the buttons make of it.
// 7. Once what loads waits for the server to come back (server-wait), a press counts as any, and the server is asked at
//    once. But one that Jellyfin takes to the very entry that waits only asks again (asksAgain), unless that entry was
//    picked or presses are owed already: a Previous goes on to Jellyfin, a Next to server-wait.
// A play of the load's player that fails forgets what is owed too: Jellyfin announces it as a start all the same (2774
// to 2777) and handles the failure 100 ms later (2778 to 2783), and a press carried out meanwhile would run into that.
// Two are owed at most (NEXTS_OWED_AT_MOST), either way: a further one during the load is dropped. A key held down
// sends many: jellyfin-web calls nextTrack at each repeat of a Next key (keyboardNavigation.js 248, inputManager.js 125
// to 130), and the browser clicks a focused Next button at each repeat of Enter (seen in Chromium). Without the
// limit, playback would go on by all of them after the key's release; with it, by two at most (each load's start
// carries one out, and the repeats during the next load top the count up again). Its cost: a fourth press and any
// later one during a single load is lost.
// Left alone: a video to go to (jellyfin-web calls nextTrack for them itself: upnextdialog.js 112, mediaSegmentManager.ts 55); a
// SyncPlay group; another plugin's player; a player with a queue of its own.
// After an upgrade, at rule 2: the queue's place still where the load was asked from is the bug; the place already at
// the loading entry is Jellyfin having moved it at the press (clean). A Jellyfin that fixes this another way reads as
// the bug: retired by a plugin release then (FixedIn).
var nextLoad = null; // the song asked for while it loads: { entry, from, player, at, own: Jellyfin's own Next, pick, last: of the queue }
var nextsOwed = 0; // what was pressed during it: Nexts, less the Previouses
var NEXT_LOAD_LASTS = 30000;
var NEXTS_OWED_AT_MOST = 2;
var previousTaken = false; // whether the last click on a Previous button was carried out here (rule 6)

function forgetNexts() {
    nextLoad = null;
    nextsOwed = 0;
}

function isSong(item) {
    return !!item && item.MediaType === 'Audio';
}

// The place in the queue of the song that loads; -1 with none, or gone from the queue. What waits for the server
// (server-wait) loads however long that takes.
function placeLoading(queue) {
    if (!nextLoad || (!heldMove && Date.now() - Math.max(nextLoad.at, moveAnsweredAt) >= NEXT_LOAD_LASTS)) {
        return -1;
    }
    return queue.getPlaylist().findIndex(function (i) { return i.PlaylistItemId === nextLoad.entry; });
}

// Rules 2, 5 and 7: a press kept back (step: 1 for Next, -1 for Previous), or Jellyfin's own Next (own), while the song
// at loading loads.
function keepNext(queue, loading, step, own) {
    if (own || nextLoad.own) {
        nextLoad.own = false;
        applied('next-twice', 'left out a second ask for the song already on its way as the one before it ended');
        return;
    }
    var owed = nextsOwed + step, place = loading + owed;
    if (place >= 0 && (place < queue.getPlaylist().length || queue.getRepeatMode() === 'RepeatAll') && Math.abs(owed) <= NEXTS_OWED_AT_MOST) {
        nextsOwed = owed;
    }
    if (moveWaits()) {
        heldMove.ask();
    }
}

// The player a press naming player, or none, is for: with none current, the one the song loads for.
function pressedPlayer(pm, player) {
    return player || currentPlayer(pm) || (placeLoading(pm._playQueueManager) >= 0 ? nextLoad.player : null);
}

// The player of Jellyfin's that item is for, as Jellyfin picks one (getPlayer, 3054), or none: a book of a queue can be for another
// plugin's. The options say that no play asks (playAsks).
function forJellyfin(pm, item) {
    var player = pm.getPlayers().find(function (p) {
        return p.isLocalPlayer && p.canPlayMediaType(item.MediaType) && (!p.canPlayItem || p.canPlayItem(item, {}));
    });
    return jellyfinPlayer(player) ? player : null;
}

// Rules 1, 2, 5 and 7, at a nextTrack, previousTrack or setCurrentPlaylistItem (name; args: its arguments): whether it is
// kept back.
function nextTwiceAsk(pm, name, args) {
    var pick = name === 'setCurrentPlaylistItem', step = name === 'nextTrack' ? 1 : -1;
    var p = pressedPlayer(pm, args[pick ? 1 : 0]), own = !!ownNextAsked(name, args[0]);
    if (pm.syncPlayEnabled || !queuedPlayer(p)) {
        return false;
    }
    var queue = pm._playQueueManager, loading = placeLoading(queue), from = queue.getCurrentPlaylistItemId();
    if (loading >= 0 && !pick && !(nextLoad.own && step < 0) && !asksAgain(pm, name, args[0])) {
        if (from === nextLoad.from) {
            var kept = bug('next-twice', 'a press while the next song loaded would have counted from the song before');
            if (kept) {
                keepNext(queue, loading, step, own);
            }
            return kept;
        }
        if (from === nextLoad.entry) {
            evidence('next-twice', 'clean', 'a press while the next song loaded found the queue already moved on');
        }
    }
    forgetNexts();
    var stream = p.streamInfo, next = queueItemAsked(pm, name, args[0]);
    var into = (!own || !stream || stream.ended) && isSong(next) && next.PlaylistItemId !== from && forJellyfin(pm, next);
    if (into) {
        nextLoad = { entry: next.PlaylistItemId, from: from, player: into, at: Date.now(), own: own, pick: pick, last: queue.getPlaylist().pop() === next };
    }
    return false;
}

// Rule 3, at each playbackstart.
function nextTwiceStart(pm, player) {
    var load = nextLoad, owed = nextsOwed, queue = pm._playQueueManager;
    forgetNexts();
    if (!load || !owed || player !== load.player || queue.getCurrentPlaylistItemId() !== load.entry || (player.paused() && !pauseWanted)) {
        return;
    }
    if (queue.getCurrentPlaylistIndex() < 0 && !(load.last && owed > 0)) { // taken out of the queue (rule 4)
        return;
    }
    Promise.resolve().then(function () {
        attempt('playbackManager.nextTrack', function () {
            moveQueue(pm, owed > 0 ? 'nextTrack' : 'previousTrack', player);
            applied('next-twice', 'went ' + (owed > 0 ? 'on by a Next' : 'back by a Previous') + ' pressed while the song before was loading');
            if (nextLoad) {
                nextsOwed = owed - (owed > 0 ? 1 : -1); // with that one's load
            }
        }, []);
    });
}

// Rule 6, at a click or a dblclick on the page, before the button's own listeners.
function previousClicked(e) {
    if (!e.target || !e.target.closest || !e.target.closest('.previousTrackButton, .btnPreviousTrack')) {
        return;
    }
    if (e.type === 'click') {
        var pm = foundPm, player = pm && pressedPlayer(pm);
        previousTaken = repairing('next-twice') && !!pm && !pm.syncPlayEnabled && queuedPlayer(player) &&
            ((placeLoading(pm._playQueueManager) >= 0 && !nextLoad.own) || (e.detail > 2 && pm.isPlayingAudio(player)));
        if (previousTaken) {
            pm.previousTrack(player);
        }
    }
    if (previousTaken) {
        e.stopImmediatePropagation();
    }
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
    ['nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
        chainMethod(pm, name, function (method) {
            return function () {
                var kept = false;
                try { // not attempt(): one less call at each press
                    kept = nextTwiceAsk(pm, name, arguments);
                } catch (e) {
                    hookFailed('playbackManager.' + name, e); // the press goes on all the same
                }
                return kept ? undefined : method.apply(this, arguments);
            };
        });
    });
    ['play', 'stop'].forEach(function (name) {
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
    ['click', 'dblclick'].forEach(function (type) {
        document.addEventListener(type, previousClicked, true);
    });
    onEachPlayer(function (player) {
        if (queuedPlayer(player)) {
            onPlay(player, '__wcfNextTwicePlay', nextTwicePlay);
        }
    });
};
