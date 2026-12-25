// ================================================================== fix: early-pause: not reported
//
// Every web player: a Pause pressed after a song or video is picked, but before it starts, is lost, and the item
// plays. playbackManager's pause, unpause and playPause act on the player they name, or else on the current one
// (playbackmanager.js 12.4, 4088 to 4118), and a player becomes current only when its item's start is reported
// (onPlaybackStarted, 3366), after its play() has settled (2770). Until then the command reaches nothing, or the
// player of the item before, already stopped. Seen live on 12.4 with no plugin: a first song or video, Next, an item
// following another, and a video's first play that failed and was retried. The senders naming no player are the
// keyboard and other devices (inputManager.js 170 to 178) and the Android app's notification, headset button and
// unplugged headphones; the now-playing bar's and the video page's buttons name the current player.
// Here two values are kept, both no at first. pauseWanted: the item on its way is to come paused. pausedBefore:
// roughly whether Jellyfin's Play/Pause button shows Play while the item is on its way, which only playPause reads.
// 1. An ask to play (playbackManager's play, nextTrack, previousTrack, setCurrentPlaylistItem) sets pauseWanted to
//    no, and pausedBefore to whether the current player is paused when it has an item in hand (below), to no when
//    none is current or it isn't one of Jellyfin's two web players, and leaves it otherwise. A nextTrack while the
//    current player's stream has ended changes neither: it is Jellyfin's own, after an item's end (3599). The
//    user's Next looks the same there (pressed in that gap, or after a video's end with next-episode auto-play
//    off, where Jellyfin never moves on), so it keeps a Pause pressed since that end too: a known limit.
// 2. An item ending with another to follow (playbackstop naming a next item with an Id, the stopped player's stream
//    marked ended, 3569) sets pauseWanted to no and pausedBefore to yes. A pick's own playbackstop isn't that: the
//    old stream is cleared before it (3635, 3643). Nor is the second, late one, whose next item is the queue's
//    entry, with no Id (3601 to 3608).
// 3. A command sets both to the same: pause yes, unpause no, playPause, with an item in hand, yes if that player
//    plays and no if it is paused, and otherwise the opposite of pausedBefore. playPause calls pause or unpause
//    itself (4094 to 4097): the values are set after Jellyfin's own code has run, so the outer call's stand.
// 4. When a first play() succeeds on one of Jellyfin's two web players with pauseWanted yes and the player not
//    paused, that player's pause() is called, before Jellyfin reports the start. Either way pausedBefore becomes
//    whether the player is paused.
// 5. A first play() that fails (or its retry failing) pauses nothing and sets pausedBefore to yes: Jellyfin reports
//    that start all the same (2777) and may retry. That player is remembered: until a retry succeeds, or rule 1 or 2
//    applies, it has no item in hand, and its retry's success is rule 4's start.
// A player has an item in hand when it is one of Jellyfin's two web players, its stream hasn't ended and has either
// started (streamInfo.started, set once the start is reported, 3398) or is a reload of the item it plays (isReload).
// A command counts only while no player is current or the current one is one of the two, naming no player, the
// current one, or, with none current, one of the two; never in a SyncPlay group (playbackManager.syncPlayEnabled,
// syncPlay/ui/players/NoActivePlayer.js 79 and 111, which also puts its own functions in place of these three). It
// always goes on to Jellyfin unchanged. A stream reloaded while its item plays is not a start. No other player is
// ever called, not even to ask whether it is paused: another plugin's player sees to its own items.
// Not checked after an upgrade: when the play settles, a Jellyfin that had fixed this might not have paused the
// player yet, and a player found paused might only have been refused its play by the browser (app-autoplay's
// case), so neither the bug nor a clean pass can be told. Retired by a plugin release (FixedIn).
var pauseWanted = false, pausedBefore = false, pauseFailed = null; // pauseFailed: the player whose first play failed

function itemInHand(player) {
    var stream = webPlayer(player) && player.streamInfo;
    return !!stream && (!!stream.started || isReload(stream)) && !stream.ended && player !== pauseFailed;
}

// Rule 1.
function earlyPauseAsk(pm, name) {
    var current = pm.getCurrentPlayer();
    if (name === 'nextTrack' && streamEnded(current)) {
        return;
    }
    if (!webPlayer(current)) {
        pausedBefore = false;
    } else if (itemInHand(current)) {
        pausedBefore = !!current.paused();
    }
    pauseWanted = false;
    pauseFailed = null;
}

// Rule 3: what a command (pause, unpause or playPause, naming player or none) sets both values to once Jellyfin's
// own code has run, or null for one that doesn't count.
function earlyPauseCommand(pm, name, player) {
    var current = pm.getCurrentPlayer();
    if (pm.syncPlayEnabled) {
        return null;
    }
    if (current ? !webPlayer(current) || (player && player !== current) : player && !webPlayer(player)) {
        return null; // another player current, or named
    }
    if (name !== 'playPause') {
        return name === 'pause';
    }
    return itemInHand(current) ? !current.paused() : !pausedBefore;
}

// Rules 4 and 5, at each play of one of Jellyfin's two web players: Jellyfin's own answer to the play comes after
// this one, added to the same promise later.
function earlyPausePlay(streamInfo, play, player) {
    var result = play();
    if ((isReload(streamInfo) && pauseFailed !== player) || !result || typeof result.then !== 'function') {
        return result;
    }
    result.then(function () {
        attempt('a player\'s start', function () {
            if (pauseFailed === player) {
                pauseFailed = null;
            }
            if (pauseWanted && repairing('early-pause') && !(foundPm && foundPm.syncPlayEnabled) && !player.paused()) {
                player.pause();
                applied('early-pause', 'paused an item whose Pause came while it was loading (' + player.id + ')');
            }
            pausedBefore = !!player.paused();
        }, []);
    }, function () {
        pauseFailed = player;
        pausedBefore = true;
    });
    return result;
}

function hookEarlyPause(pm) {
    ['play', 'nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
        beforeMethod(pm, name, function () {
            earlyPauseAsk(pm, name);
        });
    });
    ['pause', 'unpause', 'playPause'].forEach(function (name) {
        chainMethod(pm, name, function (method) {
            return function (player) {
                var next = null;
                try { // not attempt(): one less call at each command
                    next = earlyPauseCommand(pm, name, player);
                } catch (e) {
                    hookFailed('playbackManager.' + name, e); // the command goes on all the same
                }
                var result = method.apply(this, arguments);
                if (next !== null) {
                    pauseWanted = pausedBefore = next;
                }
                return result;
            };
        });
    });
    // Rule 2.
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        if (info && info.nextItem && info.nextItem.Id && streamEnded(info.player)) {
            pauseWanted = false;
            pausedBefore = true;
            pauseFailed = null;
        }
    });
}

FIXES['early-pause'] = function () {
    withPlaybackManager(hookEarlyPause);
    onEachPlayer(function (player) {
        if (webPlayer(player)) {
            onPlay(player, '__wcfPausePlay', earlyPausePlay);
        }
    });
};
