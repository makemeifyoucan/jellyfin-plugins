// ================================================================== fix: loading-place: not reported
//
// Every web player: a film or an audiobook stopped or left while its file still loads goes back to the beginning on
// the server. playbackManager's reports take their position from getPlayerState (playbackmanager.js v12.4 2209), which
// reads the player's currentTime() (2272): 0 until the file's first part is there, when the browser goes to the place
// in the address (#t=, htmlVideoPlayer/plugin.js 602), or the player seeks as the item plays (htmlMediaHelper.js 135).
// A stop report says that 0 (onPlaybackStopped's at 3544, onPlaybackChanging's at 3615), and the server keeps it as the
// item's place. Seen live on 12.4 with no plugin: a film opened at 5:00 over another film or a theme video, then Stop,
// Home or Back while its file loaded; and a film left at 6:40, picked again from the queue (3100), then Stop while its
// file loaded.
// Here an item that hasn't played has its stop reported as failed, which keeps its place: from its player being
// handed it until that player says 'playing', a state Jellyfin reads at 0 is marked Failed. The server leaves an
// item's place and played mark as they are for a stop report marked Failed (SessionManager.cs v12.4 1178): seen live
// on 12.4, with reports posted by hand. jellyfin-web never sets Failed, its reports are copies of that state's
// PlayState (79-104), and only a stop report has a Failed for the server to read (PlaybackStopInfo.cs 60). So a stop
// needs no place from the page.
// The position of such a state depends on what can be made of it:
// - Only a stop report, when it is read before the play is answered and names no item: jellyfin-web makes no progress
//   report before streamInfo.started (3398, 3780), and the start report's read names its item (3388). It gets no
//   position, for the server's plugins: they are told of a stop with its position but not that it failed
//   (1159-1173), and take one with none for a failed start (DogEar's reads it so).
// - Read as another device is made the current player, it is what jellyfin-web plays there: from its position, or 0:00
//   with none (remotecontrolautoplay.js 5-24; the current player is the new one by then, playbackmanager.js 966). It gets
//   the saved place the item was opened at (openedPlace), and so does the stop that follows here.
// - Otherwise a start or progress report too: a play answered before the item plays (Jellyfin Desktop's players, a play
//   the browser refused, a file that failed to load, whose play Jellyfin reports as started, 2774-2782), and the start
//   reported after a Stop for the load it ended (from a player torn down, so read with no position at all; no
//   progress follows it, its stream has ended, 3569 and 3784). It gets the saved place the item was opened at, since
//   the server saves a progress report's position as the place (979-985), or, with none to trust (openedPlace), 0:00
//   as Jellyfin does: such a report takes the place to 0:00, as without the fix (the late start's, once the server
//   ends that session).
//   Never none: the server keeps a start or progress report's position as the session's last, and its own stop of a
//   session it hasn't heard from in five minutes (655-661), not marked Failed, takes an item with none for played
//   (1195-1197). Seen live on 12.4: a film marked played 10 minutes after a progress report with none.
// Left as Jellyfin reads it:
// - a position above 0: a conversion that starts at the place itself (transcodingOffsetTicks), the browser at the
//   place before the item plays, an item that plays;
// - an item that has played since its player was handed it, where a 0 may be the user's, gone back to the beginning.
//   A change's stream (isReload) is of the item the player has, and is no new handing over: while that item still
//   loads, it loads on;
// - an item the server keeps no place for (BaseItem.cs v12.4 206: only videos, Video.cs 63, and audiobooks,
//   AudioBook.cs 16): a song's report changes nothing there either way;
// - players that may not say 'playing' (LOADING_PLAYERS are those whose code does, jellyfin-web's and mpv's).
// An item that has played is lost the same way when it is left while a change's stream loads (its quality, sound or
// burned-in subtitles, the retry after an error), and with no change at all when hls.js gives up on a converted film
// whose pieces fail: Jellyfin reports 0:00 by itself then. Both seen live on 12.4 with no plugin. There the page knows
// the place better than the server: where the player last was with something loaded (shared/last-read.js). A state read
// with nothing loaded gets that place, and isn't marked Failed. Not where the new stream starts, which is where the
// item was asked to go on and can be old by then. A Stop there reaches Jellyfin by stream-stop alone, and is reported
// at that place too.
// Judged at a stop alone, and only for an item opened at a place (its playOptions' start: a change made before
// anything loaded has its stream start at 0 wherever the item was opened), where a Jellyfin that handled this would
// read that place: read at 0 is the bug, read at a place with the player itself still at 0 a clean pass (with the
// player there too, it may be the browser's doing, as today). An item that has played, stopped with nothing loaded: read
// at 0 though it was further on is the bug, read at a place while a change's stream loads and the player is still at 0
// a clean pass. Counted at each stop, unless a progress report may have taken the item to 0:00 before it. Watching, the
// bug is only told, and the fix is on from then on.
// A player handed an item (above): not played, until the player says 'playing'. A player the page had before the fixes
// has its play wrapped only at its first start (onEachPlayer): its first item is one it hasn't played either.
function handedItem(stream, play, player) {
    if (!isReload(stream)) {
        player.__wcfItemPlayed = player.__wcfItemAtZero = false;
        // Noted now: a new press of Resume gives the item its own options while this stream loads or plays (2353).
        player.__wcfOpening = stream.item && stream.item.playOptions;
        forgetLast(player, stream);
    }
    return play();
}

// The item player was handed, of a kind the server keeps a place for (above); else null.
function placedItem(player) {
    var stream = loadingPlayer(player) && player.streamInfo, item = stream && stream.item;
    return item && (item.MediaType === 'Video' || item.Type === 'AudioBook') ? item : null;
}

// The saved place the item of a stream was opened at: the one the page fetched with it. 0 where it can't be trusted:
// - opened at its beginning;
// - its opening (its playOptions, kept for a pick from the queue, 3100) has played since: the place is out of date, and
//   may be of a film since finished;
// - several versions: the server books a report on the version played, and the place may be another's.
function openedPlace(stream) {
    var item = stream.item, opened = item.playOptions, data = item.UserData;
    if (!opened || !opened.startPositionTicks || opened.__wcfPlayed || !data ||
        (stream.mediaSource && stream.mediaSource.hasAlternateVersions)) {
        return 0;
    }
    return data.PlaybackPositionTicks || 0;
}

// A state of an item that has played. last: where the player last was, for one read with nothing loaded (noteRead).
function changedState(state, player, last) {
    var play = state.PlayState, stream = player.streamInfo;
    if (last && last.ticks > 0) {
        state.__wcfLoading = { bug: true, at: last.ticks };
        if (repairing('loading-place')) {
            play.PositionTicks = last.ticks;
            state.__wcfLoading.counted = true;
        }
    } else if (play.PositionTicks > 0 && isReload(stream) && !stream.started && !player.currentTime() && !stream.transcodingOffsetTicks) {
        state.__wcfLoading = { clean: true };
    }
}

// Each state read (noteReads). args: getPlayerState's; naming its item, the read is the start report's. current: the
// current player, another device's when the item is being moved there.
function loadingState(state, player, last, args, current) {
    var play = state && state.PlayState, item = play && placedItem(player);
    if (!item) {
        return;
    }
    if (player.__wcfItemPlayed) {
        changedState(state, player, last);
        return;
    }
    var named = !!args[1], moved = !!current && !current.isLocalPlayer;
    var atPlace = !!item.playOptions && item.playOptions.startPositionTicks > 0; // opened at a place: judged
    if (play.PositionTicks > 0) {
        if (atPlace && !player.currentTime() && !player.streamInfo.transcodingOffsetTicks) {
            state.__wcfLoading = { clean: true };
        }
        return;
    }
    // 0, or NaN from a player already torn down
    var read = state.__wcfLoading = { bug: atPlace };
    if (repairing('loading-place')) {
        var stream = player.streamInfo;
        play.Failed = true;
        play.PositionTicks = named || moved || stream.started ? openedPlace(stream) : null; // null: only a stop report (above)
        if (stream.started && play.PositionTicks === 0) { // a progress report may have said so: the place is gone
            player.__wcfItemAtZero = true;
        }
        read.counted = !player.__wcfItemAtZero;
    }
}

function loadingStop(e, info) {
    var state = info && info.state, read = state && state.__wcfLoading;
    if (!read) {
        return;
    }
    delete state.__wcfLoading; // Jellyfin can announce one stop twice (3602)
    if (read.clean) {
        evidence('loading-place', 'clean', 'Jellyfin kept the place of an item stopped while it loaded');
        return;
    }
    if (read.bug) {
        bug('loading-place', (read.at ? 'an item stopped at ' + clock(read.at) + ' while a new stream of it' : 'an item opened at a place and stopped while it') + ' loaded: Jellyfin read 0:00');
    }
    if (read.counted) {
        applied('loading-place', read.at ? 'reported an item stopped while a new stream of it loaded where it was, at ' + clock(read.at) :
            'reported an item stopped while it loaded as failed: its place stays as the server has it');
    }
}

function hookLoadingPlace(pm) {
    onStateRead = loadingState;
    noteReads(pm);
    onPlaybackEvent(pm, 'playbackstop', loadingStop);
}

FIXES['loading-place'] = function () {
    withPlaybackManager(hookLoadingPlace);
    onEachPlayer(function (player) {
        if (loadingPlayer(player)) {
            onPlay(player, '__wcfHandedItem', handedItem);
        }
    });
    onTrigger('playing', function (player, args, dispatch) {
        if (loadingPlayer(player)) {
            // None noted: its first item, on a player the page had before the fixes (handedItem).
            var item = player.streamInfo && player.streamInfo.item, opened = player.__wcfOpening || (item && item.playOptions);
            player.__wcfItemPlayed = true;
            if (opened) {
                opened.__wcfPlayed = true; // (openedPlace)
            }
        }
        return dispatch();
    });
};
