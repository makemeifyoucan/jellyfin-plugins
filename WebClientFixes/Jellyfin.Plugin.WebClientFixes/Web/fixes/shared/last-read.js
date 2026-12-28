// ================================================================== shared: where a player last was, and whether paused
//
// A change of an item's stream (quality, sound, burned-in subtitles, the retry after an error: isReload) empties the
// player: until the new stream's first part is there it is at 0:00, and paused or not as the browser has it, whatever it
// was before. So is a player whose hls.js has given up on a stream (htmlMediaHelper.js v12.4 277-292 destroys it, which
// takes the source off the element). jellyfin-web keeps neither the place nor the pause: its reports read the player
// (playbackmanager.js v12.4 2202 and 2209).
// Here each state playbackManager reads (getPlayerState: at every timeupdate, pause and unpause, 3762, about four a
// second while an item plays) is noted on its player while it has something loaded: player.__wcfLast, { stream, ticks,
// paused }. Something is loaded when its stream has started (a change's is marked so once its play is answered, 1815;
// before that the position can be the old stream's still, or stream-position's answer, and paused the emptied
// element's) and the player's own time is
// - above 0: not the position, which can be an offset alone (server-wait puts the place there for Jellyfin's retry, on a
//   player its stream has left empty);
// - or 0, the player knowing how long the item is: at its beginning. Not for a change's stream before it has been above
//   0: a Pause ends its play's wait, and it is marked started with nothing loaded.
// loading-place answers a state read with nothing loaded with that place, and early-pause has a change's stream come
// paused as that says. It is an item's from its first stream on: a new handing over (each fix's play handler) forgets
// it, and one of another item is no answer.

// The players whose code says 'playing' (jellyfin-web's and Jellyfin Desktop's mpv ones).
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];
var lastReadHooked = false, onStateRead = null; // onStateRead(state, player, last, args, current): loading-place's look at each state

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// What was last noted of the item player has: null for none, or another item's.
function lastOf(player) {
    var last = player.__wcfLast, stream = player.streamInfo;
    return last && stream && last.stream.item === stream.item ? last : null;
}

// A state read from player: noted, answering null, or, with nothing loaded, what was last noted (null for none). A
// stream that has ended is left out: Jellyfin reads it again as the next item is picked, the player emptied.
function noteRead(play, player) {
    var stream = play && loadingPlayer(player) && !streamEnded(player) && player.streamInfo;
    if (!stream) {
        return null;
    }
    var last = lastOf(player);
    if (stream.started && (player.currentTime() > 0 || ((!isReload(stream) || (last && last.stream === stream)) && player.duration()))) {
        player.__wcfLast = { stream: stream, ticks: play.PositionTicks, paused: play.IsPaused };
        return null;
    }
    return play.PositionTicks > 0 ? null : last;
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
}
