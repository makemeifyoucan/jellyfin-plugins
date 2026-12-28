// ================================================================== shared: where a player last was, and whether paused
//
// A change of an item's stream (quality, sound, burned-in subtitles, the retry after an error: isReload) empties the
// player: until the new stream's first part is there it is at 0:00, and paused or not as the browser has it, whatever it
// was before. So is a player whose hls.js has given up on a stream (htmlMediaHelper.js v12.4 277-292 destroys it, which
// takes the source off the element). jellyfin-web keeps neither the place nor the pause: its reports read the player
// (playbackmanager.js v12.4 2202 and 2209), and so does the next change (2272).
// Here each state playbackManager reads (getPlayerState: at every timeupdate, pause and unpause, 3762, about four a
// second while an item plays) is noted on its player while its stream is loaded (below): player.__wcfLast, { stream,
// ticks, paused }. It is an item's from its first stream on: a new handing over forgets it (handedOver), and one of
// another item is no answer. A seek moves it (noteSeek).
// Three fixes read it while nothing is loaded: loading-place for the place of a report, stream-position for that of a
// change, early-pause for whether a change's stream is to come paused.

// The players whose code says 'playing' (jellyfin-web's and Jellyfin Desktop's mpv ones).
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];
var lastReadHooked = false, onStateRead = null; // onStateRead(state, player, last, args, current): loading-place's look at each state
var readingOwn = false; // the player's own time is asked for, not stream-position's answer

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// What was last noted of the item player has: null for none, or another item's.
function lastOf(player) {
    var last = player.__wcfLast, stream = player.streamInfo;
    return last && stream && last.stream.item === stream.item ? last : null;
}

// read(player), by the player's own time.
function readOwn(read, player) {
    readingOwn = true;
    try {
        return read(player);
    } finally {
        readingOwn = false;
    }
}

// Where a player holding a stream is by its time, as playbackManager's getCurrentTicks reads it (2272). 0 for one torn
// down.
function timeTicks(player) {
    return Math.floor(10000 * (Number(player.currentTime()) || 0)) + (player.streamInfo.transcodingOffsetTicks || 0);
}

function ownTicks(player) {
    return readOwn(timeTicks, player);
}

// Whether player, holding a stream, has it loaded, so that its time and its pause are the item's:
// - the stream has started (a change's is marked so once its play is answered, 1815; before that the element can hold
//   the old one still, with the new one's offset);
// - its element, of jellyfin-web's players, has something of it and no error: not one a Pause made Jellyfin take for
//   started, nor one whose file was refused, which Chromium pauses;
// - it is above 0, or at its beginning: at 0, knowing how long the item is. Not a change's stream that hasn't been
//   above 0 yet: it is still to go to its place.
function streamLoaded(player) {
    var stream = player.streamInfo, el = webPlayer(player) && loadElement(player), last = lastOf(player);
    return !!stream.started && (el ? el.readyState > 0 && !el.error : !webPlayer(player)) &&
        (ownTicks(player) > 0 || ((!isReload(stream) || (!!last && last.stream === stream)) && !!player.duration()));
}

// Where a stream was asked to start.
function startOf(stream) {
    return stream.playerStartPositionTicks || stream.transcodingOffsetTicks || 0;
}

// Where the item of a player with nothing loaded is: where it last was, else where its first stream is to start, or was
// sought to since.
function placeOf(player) {
    var stream = player.streamInfo, last = lastOf(player);
    return last ? last.ticks : stream.__wcfSought === undefined ? startOf(stream) : stream.__wcfSought;
}

// player is handed a stream (the play handlers of the fixes that read it): another item's, which forgets what was noted,
// or the one a seek asked for (changeStream, of a stream the player can't seek in), which starts there. The old stream
// plays on until then, and is noted.
function handedOver(player, stream) {
    var last = player.__wcfLast;
    if (!isReload(stream)) {
        player.__wcfLast = null;
    } else if (last && last.stream.__wcfSought === startOf(stream)) {
        last.ticks = startOf(stream);
    }
}

// A state read from player: noted, answering null, or, with nothing loaded, what was last noted (null for none). A
// stream that has ended is left out: Jellyfin reads it again as the next item is picked, the player emptied.
function noteRead(play, player) {
    if (!play || !loadingPlayer(player) || !player.streamInfo || streamEnded(player)) {
        return null;
    }
    if (!streamLoaded(player)) {
        return lastOf(player);
    }
    player.__wcfLast = { stream: player.streamInfo, ticks: play.PositionTicks, paused: play.IsPaused };
    return null;
}

// playbackManager.seek(ticks, player), done: with nothing loaded the item is there from now on. A loaded one is there
// already, or once the stream it is given comes (handedOver).
function noteSeek(player, ticks) {
    var stream = loadingPlayer(player) && player.streamInfo, last = stream && lastOf(player);
    if (!stream) {
        return;
    }
    var loaded = streamLoaded(player);
    if (last && !loaded) {
        last.ticks = ticks;
    }
    stream.__wcfSought = loaded && Math.abs(ownTicks(player) - ticks) < 10000000 ? undefined : ticks;
}

function noteReads(pm) {
    if (lastReadHooked) {
        return;
    }
    lastReadHooked = true;
    afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
        var current = currentPlayer(pm), player = args[0] || current, last = noteRead(state && state.PlayState, player);
        if (onStateRead) {
            onStateRead(state, player, last, args, current);
        }
    }, 'playbackManager.getPlayerState');
    // Every seek (seekPercent, seekRelative, the OSD's slider) goes through it.
    afterMethod(pm, 'seek', null, function (self, args) {
        noteSeek(args[1] || currentPlayer(pm), Math.max(0, args[0]));
    }, 'playbackManager.seek');
}
