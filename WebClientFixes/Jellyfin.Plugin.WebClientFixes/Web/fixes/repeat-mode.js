// ================================================================== fix: repeat-mode: jellyfin-web #6908, #8595
//
// Every playbackManager.play that puts a queue in place turns Repeat off: once the player's play has settled,
// playWithIntros' callback hands the items to the queue's setPlaylist (jellyfin-web v12.4 playbackmanager.js 2370),
// which sets RepeatNone (playqueuemanager.js 42). So with an album queued and Repeat all on, Play on one of its
// tracks turns Repeat off, while picking the same track in the queue (setCurrentPlaylistItem) keeps it. The fix
// steps into that setPlaylist: handed the very items already queued (each with its Id), in the same order, while one
// of Jellyfin's players whose queue playbackManager runs is current (still the one that played the queue: the new
// play's player becomes current just after, in onPlaybackStarted, line 3366) and the play started its item in one
// too (not in another plugin's: DogEar's, for an audiobook's file in a playlist), it sets the mode the queue had
// again, on the queue itself. The play's player is told by its stream (startsInJellyfins): playbackManager keeps
// the stream it hands a player on the player (playerData is the player, lines 2163-2178; streamInfo set at 2768)
// and marks it started only in onPlaybackStarted (3398), after the setPlaylist. playbackstart follows at once
// (lines 2772-2773, 3390-3395), so the server and the playing bar hear the mode kept, and a change of Repeat while the play loaded is the mode kept. A play of other items starts with
// Repeat off, as Jellyfin has it (#6908 and #8595 ask for the mode to stay there too: left to Jellyfin).
// Checking: such a reset is the bug; such a setPlaylist that kept the mode, a clean pass. Watching (off): the bug
// is reported, and the fix, back on, puts the mode back.

// The mode to keep through the queue's setPlaylist(items): its own, unless RepeatNone, when items are its items in
// the same order (with Ids: items without, such as trailers' URLs, can't be told apart) and the current player is
// one of Jellyfin's that it plays for, as is the one the play starts in; else null.
function repeatToKeep(pm, queue, items) {
    var mode = queue.getRepeatMode();
    if (mode === 'RepeatNone' || !Array.isArray(items) || !queuedPlayer(pm.getCurrentPlayer()) || !startsInJellyfins(pm, items)) {
        return null;
    }
    var list = queue.getPlaylist();
    if (!list.length || list.length !== items.length) {
        return null;
    }
    for (var i = 0; i < list.length; i++) {
        var id = idOf(list[i] && list[i].Id);
        if (!id || id !== idOf(items[i] && items[i].Id)) {
            return null;
        }
    }
    return mode;
}

// Whether the play now replacing the queue starts in one of Jellyfin's queued players. Its stream holds one of the
// items handed to setPlaylist (an intro in front of them too: playWithIntros, playbackmanager.js 2362), or a copy of
// the one it starts with for an item with versions (getItemOfMediaSource, 2988-3008), which keeps the playOptions
// playWithIntros sets afresh on it (2353); a reload made while it opens holds the item the player plays (1763).
// Every player holding such a stream, not yet started, must be one of Jellyfin's queued players, and there must be
// one. A stream left over from another play holds other objects and says nothing of this one.
function startsInJellyfins(pm, items) {
    var players = typeof pm.getPlayers === 'function' ? pm.getPlayers() : [];
    var its = players.filter(function (p) {
        var s = p && p.streamInfo, item = s && !s.started && s.item;
        return !!item && items.some(function (i) {
            return i === item || (!!i && !!item.playOptions && i.playOptions === item.playOptions);
        });
    });
    return its.length > 0 && its.every(queuedPlayer);
}

// After that setPlaylist: the mode it reset put back (the bug), or its keeping the mode noted (a clean pass).
function keepRepeat(queue, mode) {
    var now = queue.getRepeatMode();
    if (now === mode) {
        evidence('repeat-mode', 'clean', 'the queued items played again kept ' + mode);
    } else if (now === 'RepeatNone' && bug('repeat-mode', 'the queued items played again turned ' + mode + ' off')) {
        queue.setRepeatMode(mode);
        applied('repeat-mode', 'put back ' + mode);
    }
}

function hookRepeat(pm) {
    var queue = pm._playQueueManager;
    if (!queue || ['getPlaylist', 'getRepeatMode', 'setRepeatMode'].some(function (m) { return typeof queue[m] !== 'function'; })) {
        return;
    }
    chainMethod(queue, 'setPlaylist', function (setPlaylist) {
        return function (items) {
            var mode = attempt('the queue\'s setPlaylist', repeatToKeep, [pm, queue, items]);
            var result = setPlaylist.apply(this, arguments);
            if (mode) {
                attempt('the queue\'s setPlaylist', keepRepeat, [queue, mode]);
            }
            return result;
        };
    }, '__wcfRepeat');
}

FIXES['repeat-mode'] = function () {
    withPlaybackManager(hookRepeat);
};
