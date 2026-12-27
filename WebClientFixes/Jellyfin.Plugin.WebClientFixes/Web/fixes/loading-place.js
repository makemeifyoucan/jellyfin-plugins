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
// Here an item that hasn't played tells the server no position: from its player being handed it until that player
// says 'playing', a position Jellyfin reads as 0 is reported as none, and a stop as failed. The server leaves an
// item's place and played mark as they are for a stop report marked Failed (SessionManager.cs v12.4 1178) and for a
// progress report with no position (979), and a start report's position is never saved (844): seen live on 12.4, with
// reports posted by hand. jellyfin-web never sets Failed, and its reports are copies of that state's PlayState
// (79-104).
// Both go together: a stop report with no position that isn't marked Failed has the server take the item for played
// (1195-1197). So the page needs no place of its own for the item: the one fetched with it is out of date once the
// item has played, and may be another version's.
// Whatever else reads getPlayerState meanwhile gets no position either: jellyfin-web's pages show none or 0:00
// (nowPlayingBar.js 417), and an item moved to another player before it played starts there at 0:00, as in Jellyfin
// (remotecontrolautoplay.js 15).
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
// player there too, it may be the browser's doing, as today). Counted at each stop it stepped into. Watching, the bug
// is only told, and the fix is on from then on.
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// A player handed an item (above): the mark is on the player, until it says 'playing'.
function handedItem(stream, play, player) {
    if (!isReload(stream)) {
        player.__wcfUnplayed = true;
    }
    return play();
}

// The item player was handed and hasn't played, of a kind the server keeps a place for (above); else null.
function unplayedItem(player) {
    var stream = !!player && player.__wcfUnplayed && loadingPlayer(player) && player.streamInfo, item = stream && stream.item;
    return item && (item.MediaType === 'Video' || item.Type === 'AudioBook') ? item : null;
}

function loadingState(state, player) {
    var play = state && state.PlayState, item = play && unplayedItem(player);
    if (!item) {
        return;
    }
    var atPlace = !!item.playOptions && item.playOptions.startPositionTicks > 0; // opened at a place: judged
    if (play.PositionTicks > 0) {
        if (atPlace && !player.currentTime() && !player.streamInfo.transcodingOffsetTicks) {
            state.__wcfLoading = 'clean';
        }
        return;
    }
    // 0, or NaN from a player already torn down
    state.__wcfLoading = atPlace ? 'bug' : 'left';
    if (repairing('loading-place')) {
        play.PositionTicks = null;
        play.Failed = true;
    }
}

function loadingStop(e, info) {
    var state = info && info.state, read = state && state.__wcfLoading;
    if (!read) {
        return;
    }
    delete state.__wcfLoading; // Jellyfin can announce one stop twice (3602)
    if (read === 'clean') {
        evidence('loading-place', 'clean', 'Jellyfin kept the place of an item stopped while it loaded');
        return;
    }
    if (read === 'bug') {
        bug('loading-place', 'an item opened at a place and stopped while it loaded: Jellyfin read 0:00');
    }
    if (state.PlayState.Failed) {
        applied('loading-place', 'left an item stopped while it loaded at the place the server has');
    }
}

function hookLoadingPlace(pm) {
    afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
        loadingState(state, args[0] || currentPlayer(pm));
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
        if (player && player.__wcfUnplayed) {
            player.__wcfUnplayed = false;
        }
        return dispatch();
    });
};
