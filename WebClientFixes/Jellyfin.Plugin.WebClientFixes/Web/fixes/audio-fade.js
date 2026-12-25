// ================================================================== fix: audio-fade: not reported
//
// Every web client (jellyfin-web's audio player, the Android app's Web player among them): something played within
// about 0.7 s of a stop (the user picking another song or chapter just after stopping; code playing right after
// playbackManager.stop) leaves the audio player's time frozen until the page is reloaded: the now-playing time and
// slider stand still, no progress is reported between playbackManager's 10 s timer reports, a file played to its end
// is reported stopped at 0 s, volume changes aren't saved, and the volume stays where the fade-out was cut (seen live
// in 12.4: 0.55 on the next song). htmlAudioPlayer (plugins/htmlAudioPlayer/plugin.js) fades out on stop(true):
// fade() sets _isFadingOut and lowers elem.volume by 0.15 every 100 ms, and clears the flag only at its last step;
// the stop puts back the volume it began at once the fade ends. A stop during the fade (playbackManager's
// onPlaybackChanging: stop(false) for the same player) begins with cancelFadeTimeout(), so the last step never runs,
// the first stop's promise never settles, and nothing clears the flag or puts the volume back: onTimeUpdate and
// onVolumeChange do nothing while it is set, currentTime() falls back to the element, emptied by then at a stop, and
// createMediaElement sets the saved volume only on the element it first makes (it returns the one it has after that).
// A second stop(true) cutting the fade fades out again from the cut volume, and puts that one back.
// Here the audio player (found as playbackManager announces playbackstart with it) has its stop wrapped: the volume a
// stop's fade began at is kept until the fade ends. A stop that cuts it and begins no fade of its own finds the flag
// still set (the bug): it is cleared and the volume put back, after Jellyfin's stop has paused the element. The cut
// stop's promise is left unsettled, as Jellyfin leaves it: that is what drops whatever the new play superseded (a
// player switch's play, chained on it in playAfterBitrateDetect; remotecontrolautoplay's transfer to a remote player,
// on playbackManager.stop's). One that fades out again carries the first fade's volume, put back once its own fade
// ends where Jellyfin put back the cut volume instead. A stop finding the flag set with no fade the fix saw clears it, leaving the volume, which
// isn't known. A full fade, a stop without one, other players and a TV (no fade there) are left alone.
// Checking: a stop cutting a fade, then the flag still set or the volume not put back (after a second fade, once that
// ends), is the bug (and repaired); both as they were, a clean pass. Watching (off): the bug reported, and repaired
// from then on.
// After a stop that began no fade of its own (cut: the fade it cut short, if the fix saw it), or once a fade begun by
// a stop that cut another has ended (cut: that fade, carrying the cut one's volume): the flag still set, or the volume
// not back where the cut fade began, is the bug.
function settleFade(player, cut) {
    var elem = player._mediaElement, stuck = player._isFadingOut === true;
    var lowered = !!(cut && elem) && Math.abs(elem.volume - cut.volume) >= 0.001; // within what browsers round off
    if (!stuck && !lowered) {
        if (cut) {
            evidence('audio-fade', 'clean', 'Jellyfin ended the fade-out a stop cut short');
        }
        return;
    }
    if (bug('audio-fade', (stuck ? 'time stuck' : 'volume left lowered') + ' after a stop cut its fade-out short')) {
        player._isFadingOut = false;
        if (lowered) {
            elem.volume = cut.volume;
        }
        applied('audio-fade', stuck ? 'let the audio player report its time again after a stop cut its fade-out short' + (lowered ? ', and put its volume back' : '') : 'put the audio player\'s volume back after a stop cut its fade-out short');
    }
}

// Before the audio player's stop (cut: the fade it cuts short, if the fix saw it): whether Jellyfin's stop fades out
// (but on a TV), and the volume that fade should end at: the one Jellyfin's stop reads, or, fading out again, the cut
// fade's.
function fadeAhead(player, destroyPlayer, cut) {
    var elem = player._mediaElement, fades = !!(destroyPlayer && elem && player._currentSrc);
    return { fades: fades, volume: cut ? cut.volume : fades ? elem.volume : null };
}

// jellyfin-web's audio player (htmlAudioPlayer): its stop wrapped, once.
function hookFades(player) {
    if (!player || player.id !== 'htmlaudioplayer' || player.__wcfFade || typeof player.stop !== 'function') {
        return;
    }
    var stop = player.stop;
    var fading = null; // the fade a stop began, { volume: what it began at, cut }, until it ends or is cut
    player.__wcfFade = true;
    var fadeEnded = function (f) {
        if (fading === f) {
            fading = null;
        }
        if (f.cut) {
            settleFade(player, f); // Jellyfin put back the volume this fade began at, the cut one
        }
    };
    player.stop = keepMarks(function (destroyPlayer) {
        var cut = fading;
        fading = null;
        var ahead = attempt('the audio player\'s stop', fadeAhead, [player, destroyPlayer, cut]);
        var result = stop.apply(this, arguments);
        if (!ahead) {
            return result; // failing, as Jellyfin left it
        }
        var fades = ahead.fades, volume = ahead.volume;
        try {
            if (!fades) {
                if (cut || player._isFadingOut === true) {
                    settleFade(player, cut);
                }
            } else if ((cut || player._isFadingOut === true) && result && typeof result.then === 'function') {
                var f = fading = { volume: volume, cut: !!cut }; // (one cut at 0.15 or less fades in a single step)
                result.then(function () {
                    attempt('the audio player\'s stop', fadeEnded, [f]); // failing, as Jellyfin left it
                }, noop);
            }
        } catch (e) {
            hookFailed('the audio player\'s stop', e); // as Jellyfin left it
        }
        return result;
    }, stop);
}

FIXES['audio-fade'] = function () {
    onPlayerStart(hookFades);
};
