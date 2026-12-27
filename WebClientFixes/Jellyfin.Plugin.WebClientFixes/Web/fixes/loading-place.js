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
// needs no place from the page: the one fetched with the item is out of date once the item has played, and may be
// another version's.
// The position of such a state depends on what can be made of it:
// - Only a stop report, when it is read before the play is answered and names no item: jellyfin-web makes no progress
//   report before streamInfo.started (3398, 3780), and the start report's read names its item (3388). It gets no
//   position, for the server's plugins: they are told of a stop with its position but not that it failed
//   (1159-1173), and take one with none for a failed start (DogEar's reads it so).
// - A start or progress report too, otherwise: a play answered before the item plays (Jellyfin Desktop's players,
//   a play the browser refused, a file that failed to load, whose play Jellyfin reports as started, 2774-2782), and
//   the start reported after a Stop for the load it ended (read from a player torn down, so with no position at
//   all). The server saves a progress report's position as the place (979-985), and keeps a start or progress
//   report's as the session's last, which its own stop of a session it hasn't heard from in five minutes (655-661),
//   not marked Failed, saves: with none, it takes the item for played (1195-1197). Seen live on 12.4: a film marked
//   played 10 minutes after a progress report with none, and at 0:00 after a start report at 0:00. So it gets the
//   place the page has for the item (pagePlace), as close to the server's as the page can tell, else 0:00, never
//   none. That place can be out of date for an item played since it was fetched (picked again from the queue).
// Left as Jellyfin reads it:
// - a position above 0: a conversion that starts at the place itself (transcodingOffsetTicks), the browser at the
//   place before the item plays, an item that plays;
// - an item that has played since its player was handed it, where a 0 may be the user's, gone back to the beginning.
//   A change's stream (isReload) is of the item the player has, and is no new handing over: while that item still
//   loads, it loads on; once it has played, a change left while its new stream loads loses the place, as without
//   the fix (a Stop there is stream-stop's);
// - an item the server keeps no place for (BaseItem.cs v12.4 206: only videos, Video.cs 63, and audiobooks,
//   AudioBook.cs 16): a song's report changes nothing there either way;
// - players that may not say 'playing' (LOADING_PLAYERS are those whose code does, jellyfin-web's and mpv's).
// Judged at a stop alone, and only for an item opened at a place (its playOptions' start: a change made before
// anything loaded has its stream start at 0 wherever the item was opened), where a Jellyfin that handled this would
// read that place: read at 0 is the bug, read at a place with the player itself still at 0 a clean pass (with the
// player there too, it may be the browser's doing, as today). Counted at each stop it gave no position, or the page's
// place: with neither, a progress report may have taken the place already. Watching, the bug is only told, and the
// fix is on from then on.
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// A player handed an item (above): not played, until the player says 'playing'. A player the page had before the fixes
// has its play wrapped only at its first start (onEachPlayer): its first item is one it hasn't played either.
function handedItem(stream, play, player) {
    if (!isReload(stream)) {
        player.__wcfItemPlayed = false;
    }
    return play();
}

// The item player was handed and hasn't played, of a kind the server keeps a place for (above); else null.
function unplayedItem(player) {
    var stream = !!player && !player.__wcfItemPlayed && loadingPlayer(player) && player.streamInfo, item = stream && stream.item;
    return item && (item.MediaType === 'Video' || item.Type === 'AudioBook') ? item : null;
}

// The place the page has for the item a stream is of, or 0: the one fetched with it, unless it has several versions
// (the server books a report on the version played, and that place may be another's).
function pagePlace(stream) {
    var data = !(stream.mediaSource && stream.mediaSource.hasAlternateVersions) && stream.item.UserData;
    return (data && data.PlaybackPositionTicks) || 0;
}

// named: the read names its item (the start report's).
function loadingState(state, player, named) {
    var play = state && state.PlayState, item = play && unplayedItem(player);
    if (!item) {
        return;
    }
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
        var stream = player.streamInfo, stopOnly = !named && !stream.started; // what can be made of it (above)
        play.Failed = true;
        play.PositionTicks = stopOnly ? null : pagePlace(stream);
        read.counted = stopOnly || play.PositionTicks > 0;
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
        bug('loading-place', 'an item opened at a place and stopped while it loaded: Jellyfin read 0:00');
    }
    if (read.counted) {
        applied('loading-place', 'reported an item stopped while it loaded as failed: its place stays as the server has it');
    }
}

function hookLoadingPlace(pm) {
    afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
        loadingState(state, args[0] || currentPlayer(pm), !!args[1]);
    }, 'playbackManager.getPlayerState');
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
            player.__wcfItemPlayed = true;
        }
        return dispatch();
    });
};
