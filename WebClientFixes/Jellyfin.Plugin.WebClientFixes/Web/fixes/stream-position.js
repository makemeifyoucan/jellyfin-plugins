// ================================================================== fix: stream-position: jellyfin-web #8725
//
// Changing quality, audio or (burned-in) subtitles reloads a video at the position playbackManager reads as
// player.currentTime() plus the stream's transcoding offset (getCurrentTicks, playbackmanager.js v12.4 2272). With
// nothing loaded that isn't where the video is: the element is at 0 until the stream's first part is there, or, just
// handed another stream, still at the old one's time with the new one's offset. So a change made while the screen is
// still black, from another change, the item's opening at a place or Jellyfin's retry after an error, starts the video
// over (or elsewhere).
// Here a change (one of the three setters) has the player answer its time, while it has nothing loaded, so that
// playbackManager reads where the item is (placeOf, shared/last-read.js). It does so for as long as the player has that
// item: playbackManager asks for the time of a quality change only later (setMaxStreamingBitrate asks the server first,
// 1410), when the player may have been emptied since. Once something is loaded the player's own time is right.
// Left as Jellyfin reads it: a position within 10 s of the place (a stream that isn't HLS has its offset where it
// starts, by then a little behind), and a place before the stream's offset, which no player's time can say.
// Only jellyfin-web's video player: Jellyfin's audio player reloads its <audio>, which this fix has never followed; the
// desktop app's and the Android app's players play outside the page. Another plugin's player is left alone.
// Checking: judged by the first time asked for after a change, told once that change's stream is handed over, as only
// then is it known to have reloaded (a text subtitle doesn't, nor asks): read with nothing loaded, over 10 s off is the
// bug; nearer a clean pass, during a change's reload, the element itself at 0. Nothing for an item in its first 10 s,
// where a 0 says nothing, nor for the Auto quality, whose test of the connection takes seconds. Watching (off):
// Jellyfin's position is used, and the bug reported.
var STREAM_CHANGES = ['setMaxStreamingBitrate', 'setAudioStreamIndex', 'setSubtitleStreamIndex'];
var POSITION_NEAR = 100000000; // 10 s

// The time a player whose item has had a change answers, own being its own. player.__wcfChange: { item, name, asked (its
// time has been asked for since), judged (what the first answer showed), auto (the Auto quality) }.
function changeTime(player, own) {
    var change = player.__wcfChange, stream = player.streamInfo;
    if (!change || !stream || change.item !== stream.item) {
        return own;
    }
    var first = !change.asked;
    change.asked = true;
    if (streamLoaded(player)) {
        return own;
    }
    var place = placeOf(player), was = readOwn(foundPm.getCurrentTicks, player), offset = stream.transcodingOffsetTicks || 0;
    var wrong = Math.abs(was - place) > POSITION_NEAR && place > offset - POSITION_NEAR;
    if (first && (wrong || (place > POSITION_NEAR && isReload(stream) && !own))) {
        change.judged = { wrong: wrong, place: place, was: was };
    }
    return wrong && repairing('stream-position') ? Math.max(0, place - offset) / 10000 : own;
}

// jellyfin-web's video player's play.
function positionPlay(streamInfo, play, player) {
    var change = player.__wcfChange, judged = change && change.judged;
    handedOver(player, streamInfo);
    if (!isReload(streamInfo)) {
        player.__wcfChange = null;
    } else if (judged && !change.auto) {
        change.judged = null;
        if (!judged.wrong) {
            evidence('stream-position', 'clean', 'Jellyfin kept the position through a change while a stream loaded');
        } else if (bug('stream-position', change.name + ' while a stream loaded: Jellyfin read ' + clock(judged.was) + ' instead of ' + clock(judged.place))) {
            applied('stream-position', change.name + ': kept ' + clock(judged.place) + ' (Jellyfin read ' + clock(judged.was) + ')');
        }
    }
    return play();
}

function beforeStreamChange(player, name, value) {
    if (!jellyfinPlayer(player) || player.id !== 'htmlvideoplayer' || !player.streamInfo) {
        return;
    }
    onPlay(player, '__wcfPosition', positionPlay);
    if (!player.__wcfTime) {
        player.__wcfTime = chainMethod(player, 'currentTime', function (method) {
            return function () {
                var own = method.apply(this, arguments);
                try { // not attempt(): one less call at each reading
                    return arguments.length || readingOwn ? own : changeTime(player, own);
                } catch (e) {
                    hookFailed('a player\'s currentTime', e);
                    return own;
                }
            };
        });
    }
    // Where it is now, if it plays: the last state read can be a quarter of a second old.
    noteRead({ PositionTicks: ownTicks(player), IsPaused: player.paused() }, player);
    player.__wcfChange = { item: player.streamInfo.item, name: name, auto: !!value && !!value.enableAutomaticBitrateDetection };
}

function hookStreamChanges(pm) {
    noteReads(pm);
    STREAM_CHANGES.forEach(function (name) {
        chainMethod(pm, name, function (method) {
            return function (value, named) {
                var player = named || pm.getCurrentPlayer(), before = player && player.__wcfChange;
                attempt('playbackManager.' + name, beforeStreamChange, [player, name, value]);
                var result = method.apply(this, arguments);
                // Subtitles that reload the video ask for its time at once: else it was no change, and the one before stands.
                if (name === 'setSubtitleStreamIndex' && player && player.__wcfChange && !player.__wcfChange.asked) {
                    player.__wcfChange = before;
                }
                return result;
            };
        });
    });
}

FIXES['stream-position'] = function () {
    withPlaybackManager(hookStreamChanges);
};
