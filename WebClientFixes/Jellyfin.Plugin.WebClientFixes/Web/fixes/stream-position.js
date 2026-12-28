// ================================================================== fix: stream-position: jellyfin-web #8725
//
// Changing quality, audio or (burned-in) subtitles reloads a transcoded video at the position playbackManager
// reads as player.currentTime() plus the stream's transcoding offset. Once the reload has set the new stream (its
// offset 0 for HLS), the video element is back at 0 until the new stream starts, so a second change made while the
// screen is still black reads the position as 0 (or another stream's offset) and the video starts over. The position
// before the first change is kept; while that change's reload runs (from playbackManager handing the player the
// item's new stream, within 15 s of the change, to the video element's playing), a further change finds the player's
// time answered from it, so playbackManager reloads at the kept position. Each change made while one is kept expects a reload of its own: a reload that starts
// playing while a later change's is still to come (it hasn't started loading) leaves the position kept for that one,
// so a third quick change, during the second reload, still finds it. A kept position belongs to its item and player,
// and a seek replaces it; a change that reloads nothing within 15 s lets it go, so no later, unrelated reload
// (another video's, a seek's) takes it. A change made while an item's first stream loads, or Jellyfin's retry
// after an error, reads 0 the same way: it finds the place that stream was to start at.
// Only jellyfin-web's video player and its element (video.htmlvideoplayer), whose reload the kept position waits for:
// Jellyfin's other players reload no video element on the page (the audio player reloads its <audio>, which this fix
// has never followed; the desktop app's and the Android app's players play outside the page). Another plugin's player
// and its element are left alone.
// Checking: a change during a reload where Jellyfin's own position is over 10 s off the kept one is the bug; one
// where it agrees is a clean pass. Watching (off): Jellyfin's position is used, and the bug reported.
var STREAM_CHANGES = ['setMaxStreamingBitrate', 'setAudioStreamIndex', 'setSubtitleStreamIndex'];
var RELOAD_STARTS = 15000; // a change that reloads sets the new stream within this (playbackManager asks the server first)
var reloadPending = null; // { player, item, ticks, reloading, since, expected (reloads still to start), answerMs }

function endReload() {
    var p = reloadPending;
    reloadPending = null;
    var player = p && p.player, kept = player && player.__wcfCurrentTime;
    if (kept && player.currentTime === kept.wrapper) {
        // As it was; unless something wrapped it since, whose wrapper stays (this one under it passing straight through).
        if (kept.own) {
            player.currentTime = kept.orig;
        } else {
            delete player.currentTime; // the player's class's again
        }
        delete player.__wcfCurrentTime;
    }
}

// The kept position, if it still belongs to what plays: the same player and item, and its reload started in time
// (once started, for a minute at most).
function pendingFor(player, item) {
    var p = reloadPending;
    if (p && (p.player !== player || p.item !== item || Date.now() - p.since > (p.reloading ? 60000 : RELOAD_STARTS))) {
        endReload();
        return null;
    }
    return p;
}

function answerPosition(player, p, own) {
    var kept = player.__wcfCurrentTime, orig = kept ? kept.orig : player.currentTime;
    if (typeof orig !== 'function') {
        return false;
    }
    // own = floor(10000 * currentTime) + offset: the offset playbackManager adds is own less the player's own part.
    var offset = own - Math.floor(10000 * (Number(orig.call(player)) || 0));
    p.answerMs = Math.max(0, (p.ticks - offset) / 10000);
    if (!kept) {
        var wrapper = function () {
            var r = reloadPending;
            if (arguments.length === 0 && r && r.player === player && r.reloading && r.answerMs !== undefined) {
                return r.answerMs;
            }
            return orig.apply(player, arguments);
        };
        player.__wcfCurrentTime = { orig: orig, wrapper: wrapper, own: Object.prototype.hasOwnProperty.call(player, 'currentTime') };
        player.currentTime = keepMarks(wrapper, orig);
    }
    return true;
}

// jellyfin-web's video player's play: the item's new stream (isReload) starts the reload a kept position waits for.
// playbackManager's setSrcIntoPlayer sets that stream, and with it the offset it reads the position with, just before.
function positionPlay(streamInfo, play, player) {
    var p = reloadPending;
    if (p && p.player === player && isReload(streamInfo)) {
        if (p.reloading || Date.now() - p.since <= RELOAD_STARTS) {
            p.reloading = true;
            p.expected = Math.max(0, p.expected - 1);
            p.answerMs = undefined; // a new stream (its own offset): Jellyfin's position is looked at afresh
        } else {
            endReload(); // not the change's reload: that change reloaded nothing
        }
    }
    return play();
}

function keepPosition(player, p, own, name) {
    if (answerPosition(player, p, own)) {
        applied('stream-position', name + ': kept ' + clock(p.ticks) + ' (Jellyfin read ' + clock(own) + ')');
    }
}

function beforeStreamChange(pm, player, name) {
    if (!jellyfinPlayer(player) || player.id !== 'htmlvideoplayer') {
        return;
    }
    onPlay(player, '__wcfPosition', positionPlay);
    // The position as the change takes it: the player's own.
    var item = streamItem(player.streamInfo), ticks = pm.getCurrentTicks(player) || 0;
    var p = pendingFor(player, item);
    if (!p) {
        // The current stream plays: Jellyfin's position is right. Kept for a change during the reload.
        reloadPending = p = { player: player, item: item, ticks: ticks, reloading: false, since: Date.now(), expected: 1 };
        // Unless it still loads, as the item's first or Jellyfin's retry after an error: read at 0, it would have started
        // at its place (past a second).
        var stream = player.streamInfo, start = !ticks && stream && !stream.started && stream.playerStartPositionTicks;
        if (start > 10000000 && bug('stream-position', name + ' while a stream loads: Jellyfin read 0:00 instead of ' + clock(start))) {
            p.ticks = start;
            p.reloading = true;
            keepPosition(player, p, ticks, name);
        }
        return;
    }
    p.since = Date.now();
    p.expected++;
    if (!p.reloading) {
        p.ticks = ticks; // a stream plays (none of the reloads has started yet, or an earlier one plays): right too
        return;
    }
    if (p.answerMs !== undefined) {
        return; // answered from the kept position already in this reload: Jellyfin reads that again
    }
    if (Math.abs(ticks - p.ticks) <= 10 * 10000000) {
        evidence('stream-position', 'clean', 'Jellyfin kept the position through a change during a reload');
        return;
    }
    if (bug('stream-position', name + ' during a reload: Jellyfin read ' + clock(ticks) + ' instead of ' + clock(p.ticks))) {
        keepPosition(player, p, ticks, name);
    }
}

function hookStreamChanges(pm) {
    // Media events don't bubble; on the document in the capture phase they are seen for every video element.
    document.addEventListener('playing', function (e) {
        var p = reloadPending;
        if (p && p.reloading && jellyfinMedia(e.target) && e.target.tagName === 'VIDEO') {
            if (p.expected > 0) {
                p.reloading = false; // a later change's reload is still to start: kept for it
            } else {
                endReload();
            }
        }
    }, true);
    STREAM_CHANGES.forEach(function (name) {
        beforeMethod(pm, name, function (self, args) { // (value, player)
            beforeStreamChange(pm, args[1] || pm.getCurrentPlayer(), name);
        });
    });
    // Every seek (seekPercent, seekRelative, the OSD's slider) goes through seek: the position it goes to replaces
    // the kept one.
    beforeMethod(pm, 'seek', endReload);
}

FIXES['stream-position'] = function () {
    withPlaybackManager(hookStreamChanges);
};
