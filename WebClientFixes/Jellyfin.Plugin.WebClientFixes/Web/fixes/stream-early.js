// ================================================================== fix: stream-early: not reported
//
// Every web player: a stream change made before the item's first stream plays (a quality, audio or subtitle change, a
// seek in a transcode that can't seek in place, or the retry after the first stream failed, right as it starts) plays,
// but playbackManager goes back to the first stream. playAfterBitrateDetect hands the first stream to player.play,
// and once that play settles onPlaybackStarted makes it the player's stream (playerData.streamInfo, which is the player
// itself). A changeStream before then makes its new stream the player's and plays it (setSrcIntoPlayer); the new
// source aborts the first play, which jellyfin-web's own players answer as played (htmlMediaHelper takes an AbortError
// for success), and a first play that failed is answered there too: either way onPlaybackStarted comes after the
// change, and puts the first stream back. From then on playbackManager has the first stream's play session (the next
// change's stopActiveEncodings stops that one's transcode, leaving the playing one running on the server), address,
// play method (the dashboard shows Direct Play for a transcode) and media source, and, where a stream has a
// transcoding offset (a transcode that isn't HLS, started where it was asked for), every position after is off by
// the difference between the two streams' starts.
// Here, at the player's playbackstart (onPlaybackStarted's, before any listener): when what the player plays (its
// currentSrc) is a reload of the item (its _currentPlayOptions) other than the stream Jellyfin has just made the
// player's, that reload is made the player's stream again. The start report has gone out with the first stream's;
// the progress reports after it have the right one. Where the reload's source is set after the first stream started
// (the video player loads hls.js for it first, the first time a slow download), the first stream is what plays at
// playbackstart: the reload is looked at again as its play settles, the same way. The tracks and bitrate the change
// asked for (onPlaybackStarted sets the media source's defaults: the server's answer for the change has the same,
// not the tracks asked for) are put back too, as they were when the reload began to play (one it left to the server
// keeps the default); for that each of Jellyfin's own players' play is wrapped as it is registered (the first item
// included), and a reload begun while the item's first stream hadn't started (its streamInfo.started, set once
// onPlaybackStarted is done) noted. Where the first stream's source was set last (its player waited longer for it),
// it is the one that plays, and Jellyfin's books are right: left alone.
// Only Jellyfin's own players with a source (jellyfin-web's audio and video players): another plugin's player is left
// alone.
// Checking: the first stream put back over a change that plays is the bug (and repaired); the change kept as the
// player's stream at playbackstart is a clean pass. Watching: the bug reported, and repaired from then on.
function onEarlyStart(player, args, dispatch) {
    if (jellyfinPlayer(player)) { // a failure here goes on to Jellyfin's listeners (onTrigger) as if the fix weren't there
        keepEarlyChange(player, false);
    }
    return dispatch();
}

// At playbackstart, or (late) as a reload made before the first stream started has played.
function keepEarlyChange(player, late) {
    var playing = player._currentPlayOptions, kept = player.streamInfo, item = streamItem(playing);
    if (!isReload(playing) || !item || item !== streamItem(kept) || typeof player.currentSrc !== 'function' ||
        String(player.currentSrc() || '').indexOf(playing.url) !== 0) {
        return; // no change made before the first stream played, or its stream isn't the one that plays
    }
    var early = player.__wcfEarly && player.__wcfEarly.stream === playing ? player.__wcfEarly : null;
    if (kept === playing) {
        if (!late) {
            evidence('stream-early', 'clean', 'Jellyfin kept a stream change made before the first stream played');
        }
    } else if (!isReload(kept) && bug('stream-early', 'Jellyfin put the first stream back over a change made before it played')) {
        playing.playbackStartTimeTicks = kept.playbackStartTimeTicks;
        player.streamInfo = playing;
        putStreamChoices(player, early && early.choices);
        applied('stream-early', 'kept the stream of a change made before the first stream played (' + playing.playMethod + ', not the first stream\'s ' + kept.playMethod + ')');
    }
}

// The play of one of Jellyfin's own players (onPlay): an item's first stream noted; a reload of it begun before
// that stream started noted with the tracks and bitrate changeStream has just set for it, and looked at again as it
// plays.
function earlyPlay(streamInfo, play, player) {
    var first = player.__wcfFirst, early = null;
    if (!isReload(streamInfo)) {
        player.__wcfFirst = streamInfo;
        player.__wcfEarly = null;
    } else if (first && !first.started && streamItem(first) && streamItem(first) === streamItem(streamInfo)) {
        early = player.__wcfEarly = { stream: streamInfo, choices: streamChoices(player, true) };
    }
    var result = play();
    if (early && result && typeof result.then === 'function') {
        result.then(function () {
            if (player.__wcfEarly === early) {
                attempt('a player\'s play', keepEarlyChange, [player, true]);
            }
        }, noop);
    }
    return result;
}

function watchEarlyPlays(player) {
    if (jellyfinPlayer(player)) {
        onPlay(player, '__wcfEarlyPlay', earlyPlay);
    }
}

FIXES['stream-early'] = function () {
    onTrigger('playbackstart', onEarlyStart);
    onEachPlayer(watchEarlyPlays);
};
