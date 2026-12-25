// ================================================================== fix: stream-speed: not reported
//
// Every web player: the playback speed drops back to 1x whenever the video reloads its stream (a quality change; an
// audio track change wherever the browser can't switch tracks itself, Chrome and Firefox among them, or in a
// transcode; a burned-in subtitle on or off; a seek in a transcode that isn't HLS; the retry after a playback error),
// and the speed menu then shows 1x, while sessionStorage keeps the speed, so the next item plays at it again. Every
// such reload is playbackManager's changeStream handing the same item's new stream to player.play (setSrcIntoPlayer),
// the one play whose streamInfo has resetSubtitleOffset false. htmlVideoPlayer.play gives the same <video> a new
// source (setCurrentSrc: its src, or hls.js attaching it), and a new source sets playbackRate back to
// defaultPlaybackRate (1), as the HTML spec says; its promise resolves once the new source plays (playWithPromise).
// jellyfin-web sets the speed again only in the video page's updatePlaybackRate (video/index.js), on playbackstart
// and mediastreamschange, which a reload fires neither of. Here the video player (found as playbackManager announces
// playbackstart with it) has its play wrapped: before a reload, the speed is kept when it is the user's (the
// sessionStorage playbackRateSpeed playbackManager keeps, other than 1; not a speed SyncPlay set to catch up): the
// player's own or, while the reload before it hasn't played yet (a change during a reload, the retry of one that
// failed), that one's. Once the play resolves, a speed back at 1 is set again with player.setPlaybackRate,
// jellyfin-web's own, so its menu agrees. Any later play (another reload, another item) takes over. A speed the user
// picks meanwhile is theirs, as it is; other players (audio, remote ones, the Android app's own, the desktop app's)
// are left alone. Not copying the speed into defaultPlaybackRate at each ratechange, which would keep it through any
// load: that would keep SyncPlay's speeds too, and hide from the check what Jellyfin does.
// jellyfin-android #1023 reports the same in the app's own player (ExoPlayer), which no plugin reaches.
// Checking: the speed once that reload plays (after Jellyfin's own handlers, given a second): still the kept one is a
// clean pass, back at 1 the bug (and set again). Watching (off): the bug reported, and repaired from then on.
var SPEED_LOOK = 1000; // checking or watching: Jellyfin's own time to set the speed again once the reload plays
var speedKept = null; // the latest reload's { player, rate, stream }, until judged; null once a play keeping nothing begins

// The speed the user picked, as playbackManager keeps it for the session (setPlaybackRate), or null.
function chosenSpeed() {
    var v = null;
    try {
        v = window.sessionStorage.getItem('playbackRateSpeed');
    } catch (e) { /* none kept */ }
    var r = v === null ? NaN : Number(v);
    return r > 0 && isFinite(r) ? r : null;
}

// Before a reload: the speed to set again once it plays, if it is the user's: the player's own, or the one kept for
// the reload before it, still to play (whose new source set the speed back already).
function speedToKeep(player, streamInfo) {
    var speed = chosenSpeed(), before = speedKept;
    if (speed === null || speed === 1) {
        return null;
    }
    return player.getPlaybackRate() === speed || (before && before.rate === speed) ? { player: player, rate: speed, stream: streamInfo } : null;
}

// Once the reload plays (and Jellyfin's own handlers have run): the speed as Jellyfin left it, unless another play
// began meanwhile (judged when that plays, if it keeps the speed), or the player was stopped as the reload loaded.
// A reload cut off by a stop answers as one that plays (playWithPromise takes an AbortError for a play,
// htmlMediaHelper.js v12.4 201-208), on a player that keeps its <video> at 1x when the stop is for the next item;
// playbackManager has taken the reload's stream off the player by then (onPlaybackStopped, onPlaybackChanging:
// playbackmanager.js v12.4 3587, 3635), which setSrcIntoPlayer had put there before the play (1806).
function judgeSpeed(p) {
    if (speedKept !== p) {
        return;
    }
    speedKept = null;
    if (p.player.streamInfo !== p.stream) {
        return; // stopped, or handed another stream: no reload that played
    }
    var rate = p.player.getPlaybackRate(), after = 'after the video reloaded its stream';
    if (chosenSpeed() !== p.rate) {
        return; // a speed the user picked meanwhile
    }
    if (rate === p.rate) {
        evidence('stream-speed', 'clean', 'Jellyfin kept ' + p.rate + 'x ' + after);
        return;
    }
    if (rate !== 1 || !bug('stream-speed', 'back at 1x instead of ' + p.rate + 'x ' + after)) {
        return; // a speed of SyncPlay's, say
    }
    p.player.setPlaybackRate(p.rate);
    applied('stream-speed', 'set ' + p.rate + 'x again ' + after);
}

// The video player's play (onPlay): Jellyfin's play runs and answers as it is.
function speedPlay(streamInfo, play, player) {
    var kept = null;
    try {
        kept = isReload(streamInfo) ? speedToKeep(player, streamInfo) : null;
    } catch (e) {
        hookFailed('the playback speed', e); // kept nothing
    }
    speedKept = kept;
    var result = play();
    if (kept && result && typeof result.then === 'function') {
        result.then(function () {
            setTimeout(function () {
                attempt('the playback speed', judgeSpeed, [kept]); // failing, as Jellyfin left it
            }, fixing('stream-speed') ? 0 : SPEED_LOOK);
        }, function () { /* failed: playbackManager retries it (a reload, which takes the kept speed) or stops */ });
    }
    return result;
}

// jellyfin-web's video player (htmlVideoPlayer): its play wrapped, once.
function hookReloads(player) {
    if (!player || player.id !== 'htmlvideoplayer' || typeof player.getPlaybackRate !== 'function' || typeof player.setPlaybackRate !== 'function') {
        return;
    }
    onPlay(player, '__wcfSpeed', speedPlay);
}

FIXES['stream-speed'] = function () {
    onPlayerStart(hookReloads);
};
