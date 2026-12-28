// ================================================================== fix: stream-position: jellyfin-web #8725
//
// playbackManager reads where an item is as player.currentTime() plus the stream's transcoding offset (getCurrentTicks,
// playbackmanager.js v12.4 2272), and starts from there: a change of quality, audio or (burned-in) subtitles, a skip
// forward or back, the next or previous chapter, its retry after an error. That is wrong while the player isn't at the
// item's place: the element is at 0 until the stream's first part is there, or, just handed another stream, still at
// the old one's time with the new one's offset, or its player gives the old time while the part sought to is awaited.
// So a change or a skip made while the screen is still black starts the video over (or elsewhere), and a quality
// lowered because a seek hangs takes it back to before the seek.
// Here the player's time is answered from the item's place then (placeOf, shared/last-read.js), below 0 if it is before
// the stream's start (only getCurrentTicks adds the offset to it). Once the player is at its place its own time is
// right. And a stream that starts elsewhere than the item's place by then is sent there: a change asked for before a
// seek starts from before it (startAtPlace), and hls.js goes to the start it was given, whatever seek was made as it
// loaded (playsElsewhere).
// A Live TV channel has no place to keep: its new stream starts now, and is a few seconds long. Its time is left as is.
// Only jellyfin-web's two players: the desktop app's and the Android app's play outside the page, where nothing tells
// whether they are at their place. Another plugin's player is left alone.
// Checking: judged at a change (the three setters), and told once its stream is handed over, started from where the
// player was read: over 10 s off is the bug; nearer a clean pass, with a change's stream loading and the element itself
// at 0. Nothing for an item in its first 10 s, where a 0 says nothing. Watching: the bug is reported, and
// the fix is on from then on, that change's stream included.

// The time player answers, own being its own. Notes on it, for the telling, what Jellyfin read (was) and the place.
function placedTime(player, own) {
    var stream = player.streamInfo;
    if (readingOwn || !foundPm || !stream || stream.ended || channel(stream.item) || streamLoaded(player)) {
        return own;
    }
    // Asked of Jellyfin, so that one whose getCurrentTicks is right is seen as such.
    var place = placeOf(player), was = readOwn(foundPm.getCurrentTicks, player) || 0;
    var wrong = Math.abs(was - place) > POSITION_NEAR;
    player.__wcfTimeRead = wrong || (isReload(stream) && !own && place > POSITION_NEAR) ? { wrong: wrong, place: place, was: was, sought: placeNotes(player).sought } : null;
    return repairing('stream-position') ? (place - (stream.transcodingOffsetTicks || 0)) / 10000 : own;
}

// Whether an item is sent to its place: of one of jellyfin-web's players, not a Live TV channel, nor a group's.
function keepsPlace(player) {
    return webPlayer(player) && !channel(player.streamInfo.item) && repairing('stream-position') && !foundPm.syncPlayEnabled;
}

function tellSent(player, from) {
    applied('stream-position', 'went on from ' + clock(placeOf(player)) + ' (Jellyfin started the new stream at ' + clock(from) + ')');
}

// A stream first at its place, elsewhere (read) than where the item is by now: whether it is sent there. In a turn of
// its own: this is a state being read, perhaps for a stop.
function playsElsewhere(player, read) {
    var stream = player.streamInfo, notes = placeNotes(player), before = notes.stream;
    if (!keepsPlace(player)) {
        return false;
    }
    setTimeout(function () {
        notes.sent = null;
        if (player.streamInfo !== stream) {
            notes.stream = before; // put back on the player later, it is first at its place then
        } else if (!stream.ended) {
            var place = placeOf(player);
            tellSent(player, read);
            foundPm.seek(place, player);
        }
    }, 0);
    return true;
}

// A change's stream handed to player, asked for before a seek: it starts where the item is by now, if it holds the
// whole of it (a conversion that isn't HLS starts at its offset).
function startAtPlace(stream, player) {
    var start = startOf(stream);
    if (isReload(stream) && (/\.m3u8/i.test(stream.url) || stream.playMethod !== 'Transcode') && farFromPlace(player, start) && keepsPlace(player)) {
        stream.playerStartPositionTicks = placeOf(player);
        tellSent(player, start);
    }
}

// A stream handed to player: a change's tells what was read for it.
function tellPosition(stream, player) {
    var change = player.__wcfChange, read = change && (change.read || player.__wcfTimeRead), kept = repairing('stream-position');
    player.__wcfChange = player.__wcfTimeRead = null;
    if (!read || !isReload(stream) || (!change.read && change.sought !== placeNotes(player).sought) || Math.abs(startOf(stream) - (kept ? read.place : read.was)) > 10000000) {
        return; // none, or not started from there; or sought since, and which came first, that or the read, isn't known
    }
    if (!read.wrong) {
        evidence('stream-position', 'clean', 'Jellyfin kept the position through a change while a stream loaded');
    } else if (bug('stream-position', change.name + ' while a stream loaded: Jellyfin read ' + clock(read.was) + ' instead of ' + clock(read.place))) {
        if (kept) {
            applied('stream-position', change.name + ': kept ' + clock(read.place) + ' (Jellyfin read ' + clock(read.was) + ')');
        } else {
            // The fix is on from here, and this stream's start wrong (startAtPlace): the place is the one kept, or sought
            // to since.
            var notes = placeNotes(player);
            notes.ticks = notes.ticks === undefined ? read.place : notes.ticks;
            notes.sought = notes.sought === read.sought ? read.place : notes.sought;
        }
    }
}

function hookStreamChanges(pm) {
    ['setMaxStreamingBitrate', 'setAudioStreamIndex', 'setSubtitleStreamIndex'].forEach(function (name) {
        chainMethod(pm, name, function (method) {
            return function (value, named) {
                var player = named || currentPlayer(pm);
                if (!webPlayer(player) || !player.streamInfo) {
                    return method.apply(this, arguments);
                }
                // Where it is now, if it plays: the last state read can be a quarter of a second old.
                attempt('playbackManager.' + name, noteRead, [{ PositionTicks: readOwn(timeTicks, player), IsPaused: player.paused() }, player]);
                player.__wcfTimeRead = null;
                var later = name === 'setAudioStreamIndex' && player.streamInfo.playMethod !== 'Transcode' && !!player.canSetAudioStreamIndex && player.canSetAudioStreamIndex();
                var result = method.apply(this, arguments);
                // A quality change reads the time later (it asks the server first, 1410), and so does a sound track's where
                // the player can change it itself, but not this one (1352). Else at once, or nothing is reloaded.
                // One it can change reloads nothing, and the next reload is judged in its stead (an error's retry).
                if (name === 'setMaxStreamingBitrate' || player.__wcfTimeRead || later) {
                    player.__wcfChange = { name: later ? 'a reload after ' + name : name, read: player.__wcfTimeRead, sought: placeNotes(player).sought };
                }
                return result;
            };
        });
    });
}

FIXES['stream-position'] = function () {
    followPlaces();
    onStartedElsewhere = playsElsewhere;
    handedFns.push(tellPosition, startAtPlace);
    withPlaybackManager(hookStreamChanges);
    onEachPlayer(function (player) {
        if (webPlayer(player) && !player.__wcfTime) {
            player.__wcfTime = afterMethod(player, 'currentTime', null, function (self, args, own) {
                return args.length ? undefined : placedTime(player, own);
            }, 'a player\'s currentTime');
        }
    });
};
