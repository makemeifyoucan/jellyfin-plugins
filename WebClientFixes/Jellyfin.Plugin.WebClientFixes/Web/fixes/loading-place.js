// ================================================================== fix: loading-place: not reported
//
// Every web player: a film or an audiobook opened at a place, and stopped or left while its file still loads, goes
// back to the beginning on the server. playbackManager's stop report takes its position from getPlayerState, which
// reads the player's currentTime() (playbackmanager.js v12.4 2272; onPlaybackStopped's at 3528, onPlaybackChanging's
// at 3614). That is 0 until the file's first part is there: the browser goes to the place in the address (#t=,
// htmlVideoPlayer/plugin.js 602) only then, and where it can't, the player seeks as the item plays
// (htmlMediaHelper.js 135). The server keeps the 0. Seen live on 12.4 with no plugin: a film opened at 5:00 over
// another film or a theme video, then Stop, Home or Back while its file loaded.
// Here an item that hasn't played yet keeps the place it had: until its player first says 'playing' for it, getPlayerState
// answers the item's saved place (UserData, fetched with it) where Jellyfin reads 0, whatever place it was opened at,
// sought to or retried from. So the start and progress reports made meanwhile say it too. The server has kept that
// place before, so reporting it again changes nothing there (UserDataManager.cs v12.4 UpdatePlayState).
// Left as Jellyfin reads it:
// - an item that has played since it was opened (a new stream of it, a change's, is no new opening): its saved place
//   is out of date by then, and a 0 may be the user's, gone back to the beginning. An opening is the item's
//   playOptions, made anew at each play it is picked for (playbackmanager.js v12.4 2353), so the mark is on them; an
//   item picked again from the queue keeps those of its first opening (3100, 3222), and so stays marked (the page
//   isn't told the place the server has for it by then). The mark names the play that played, by its number (shared:
//   a number for each play): one item pressed twice has the second press's playOptions before the first's stream
//   reaches its player, so the two share them, and the second's stream hasn't played because the first's has. With
//   no number (neither skipped-load nor next-stop on), it counts as played;
// - one opened at its beginning (its playOptions' start, not its stream's: a change made before anything loaded has
//   its stream start at 0 wherever the item was opened), or with no saved place;
// - one with several versions: the server books the stop on the version played, UserData may be another one's;
// - players that may not say 'playing' (LOADING_PLAYERS are those whose code does, jellyfin-web's and mpv's), and a
//   conversion whose stream starts at the place itself (transcodingOffsetTicks), which reads right.
// Judged and counted at a stop alone (a playbackstop whose state is one read so): Jellyfin having read 0 is the bug.
// A clean pass is Jellyfin having read a place with the player itself still at 0: one with the player there too may
// be the browser's doing, as today. Watching, the place is only told as lost, and kept from then on.
var LOADING_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'mpvaudioplayer', 'mpvvideoplayer'];

function loadingPlayer(player) {
    return !!player && LOADING_PLAYERS.indexOf(player.id) >= 0;
}

// The opening stream plays for (above): its item's playOptions, kept on it as its player is handed it (or, for a player
// stepped into later, first says 'playing'), as the item can be picked again, with new ones, while it loads or plays.
// Picked again before that, while the server is asked for the stream, it has the second pick's.
function openingOf(stream) {
    return stream.__wcfOpened || (stream.item && stream.item.playOptions);
}

// The play a stream handed to its player is of, by its number, kept on it (0: no number, as an item played again from
// the queue): a change's stream (isReload) has none of its own, and is of the play of the stream before it, the last
// one these playOptions went to a player with that was no change's.
function openedPlay(stream, play) {
    var opened = stream.__wcfOpened = openingOf(stream), n = playNumber(stream);
    if (opened) {
        if (n || !isReload(stream)) {
            opened.__wcfLast = n;
        }
        stream.__wcfOf = opened.__wcfLast || 0;
    }
    return play();
}

// Whether the play stream is of has played since the item was opened with these playOptions (opened): the mark is
// the number of the play that did, or true for one with none. A stream with no number has played if any has.
function openingPlayed(stream, opened) {
    var by = opened.__wcfPlayed, n = stream.__wcfOf;
    return !!by && (!n || by === n);
}

// The saved place of the item player loads, to keep (above); else 0.
function unplayedPlace(player) {
    var stream = loadingPlayer(player) && player.streamInfo, opened = stream && openingOf(stream);
    if (!opened || openingPlayed(stream, opened) || !opened.startPositionTicks || stream.transcodingOffsetTicks ||
        (stream.mediaSource && stream.mediaSource.hasAlternateVersions)) {
        return 0;
    }
    return (stream.item.UserData && stream.item.UserData.PlaybackPositionTicks) || 0;
}

function loadingState(state, player) {
    var place = unplayedPlace(player), play = state && state.PlayState;
    if (!place || !play) {
        return;
    }
    if (play.PositionTicks > 0) {
        if (!player.currentTime()) {
            state.__wcfPlace = 'clean';
        }
    } else { // 0, or NaN from a player already torn down
        state.__wcfPlace = place;
        if (repairing('loading-place')) {
            play.PositionTicks = place;
        }
    }
}

function loadingStop(e, info) {
    var state = info && info.state, place = state && state.__wcfPlace;
    if (!place) {
        return;
    }
    delete state.__wcfPlace; // Jellyfin can announce one stop twice (3598)
    if (place === 'clean') {
        evidence('loading-place', 'clean', 'Jellyfin kept the place of an item stopped while it loaded');
        return;
    }
    var kept = repairing('loading-place');
    bug('loading-place', 'an item stopped while it loaded: Jellyfin read 0:00 instead of ' + clock(place));
    if (kept) {
        applied('loading-place', 'kept ' + clock(place) + ' for an item stopped while it loaded');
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
            onPlay(player, '__wcfOpenedPlay', openedPlay);
        }
    });
    onTrigger('playing', function (player, args, dispatch) {
        var stream = player && player.streamInfo, opened = stream && openingOf(stream);
        if (opened) {
            stream.__wcfOpened = opened;
            opened.__wcfPlayed = stream.__wcfOf || true;
        }
        return dispatch();
    });
};
