// ================================================================== fix: stream-stop: not reported
//
// Every web player: Stop pressed while the video (or music) reloads its stream (a quality, audio or burned-in subtitle
// change, a seek in a transcode that can't seek, the retry after an error) doesn't stop it. playbackManager's
// changeStreamToUrl sets the player's isChangingStream, waits for apiClient.stopActiveEncodings, then setSrcIntoPlayer
// hands the new stream to player.play and clears the flag only once that play settles. Stop (playbackManager.stop,
// player.stop) makes the player fire 'stopped', and onPlaybackStopped returns at once while the flag is set: no stop
// report, no playbackstop, the queue kept. Stopped during the stopActiveEncodings wait, the new stream then plays
// anyway (the video player makes itself a new <video>); stopped while that play loads, the player was torn down under
// it, so nothing plays (and with hls.js destroyed the play never settles), yet playbackManager has it playing, and the
// server the session. A stop during the change's PlaybackInfo request, before the flag is set, is handled, but the
// change goes on, and its new stream plays on a player playbackManager no longer has.
// Here a 'stopped' fired during a playbackManager.stop (never the player's own: a reload fires none) is looked at once
// Jellyfin's handlers are done with it: no playbackstop, and the flag still set (playbackManager keeps it on the
// player itself: getPlayerData returns the player), it was set aside. The flag is cleared and that 'stopped' handed to
// Jellyfin again, still within its dispatch: the player isn't torn down yet (its stop destroys it after), so
// onPlaybackStopped reads it as at any stop, and stops it: the stop report, playbackstop, the cleared queue. While the
// new stream loads and Jellyfin reads 0, the report is at where it starts (playerStartPositionTicks): the server would
// keep the 0 as the resume point. A position above 0 stands: a seek made since, the old stream playing on until the
// element has the new one. A state loading-place has marked failed (the item hasn't played yet) is left as it is:
// the server leaves that stop out, and its plugins are to hear no position for it. That play's answer is withheld
// from Jellyfin, and the player's own destroy tears it down if it plays after all. The video player's destroy can't
// when the stop came before its play gave the <video> its source: play() holds the element
// (htmlVideoPlayer/plugin.js v12.4 516), then
// waits (updateVideoUrl, 519: a request on iOS and macOS for a live HLS transcode; getIncludeCorsCredentials, 565 and
// 654) before the source goes in (577, 660). The stop's destroy takes the element out of the page and off the player
// (963-1006), play() carries on with it, and it plays outside the page, heard and out of anyone's reach. So the
// <video> the player had as the reload began is kept, and silenced if the ended load answers with it out of the page.
// Once Jellyfin has stopped a player (its playbackstop: a Stop, the item's end, or its own stop for something
// picked for another player, onPlaybackChanging's), a reload reaching it before its next item's play is a change
// left over (stopped during the stopActiveEncodings wait or the PlaybackInfo request: changeStream needs the stream
// the stop cleared), and isn't started: its play never answers (an answer would have Jellyfin report the item
// playing again). So is a reload of another item than the stream the player last played (every change is of the
// item playing: changeStream takes currentItem): another item picked for the same player during the change, after a
// Stop or without one (onPlaybackChanging stops the player for it, and nothing ends the change), would otherwise
// have the old item's stream played over it. A change left over has set its tracks and bitrate on the player and
// made itself the player's stream, with the flag set: all put back as the player had them (keepLeftOver).
// Only Jellyfin's own players: another plugin's player that playbackManager drives the same way (a stream change
// with isChangingStream) handles a stop during the change itself, so nothing is done or judged for it, and its play
// isn't wrapped.
// Checking: a stop set aside is the bug, and so is a change left over after a stop (both repaired); a stop Jellyfin
// handled with the flag set is a clean pass. Watching: the bug reported, and repaired from then on.
var stopAsked = null; // the player a playbackManager.stop is stopping, until its 'stopped' (or that stop settling)
var stopsHeard = 0; // playbackManager's playbackstop events (onPlaybackStopped fires one for each stop it handles)

// jellyfin-web's 'stopped' from a player: one fired while playbackManager.stop stops that player (one of Jellyfin's
// own) is the user's.
function onStopped(player, args, dispatch) {
    if (!player || player !== stopAsked || !jellyfinPlayer(player)) {
        return dispatch();
    }
    stopAsked = null; // one stop, one 'stopped'
    if (!listening(player, 'stopped')) {
        return dispatch(); // Jellyfin isn't listening (onPlaybackChanging unbinds it for its own stop): nothing set aside
    }
    var changing = player.isChangingStream === true, before = stopsHeard;
    var result = dispatch();
    // Not handOver's: userStopped dispatches again, and Jellyfin has had its 'stopped'. Failing, stopped as Jellyfin
    // left it.
    attempt('a stop after its listeners', userStopped, [player, changing, before, dispatch]);
    return result;
}

// The user's 'stopped', Jellyfin's handlers having run (changing: the flag as it came; before: playbackstop events
// heard until then). Set aside, it goes to Jellyfin again (dispatch), the flag cleared.
function userStopped(player, changing, before, dispatch) {
    var reload = player.__wcfReload || null;
    if (stopsHeard > before) {
        if (changing) {
            evidence('stream-stop', 'clean', 'Jellyfin stopped during a stream change');
        }
        return;
    }
    if (player.isChangingStream !== true || !bug('stream-stop', 'Stop during a stream change: Jellyfin set it aside' + (reload ? ' while the new stream loaded' : ''))) {
        return;
    }
    player.isChangingStream = false;
    var start = reload && reload.streamInfo.playerStartPositionTicks;
    var again = function () {
        try {
            dispatch();
        } catch (e) { /* a listener of Jellyfin's failing: its own error, not the fix's; the stop carried out or not */ }
    };
    try {
        if (typeof start === 'number') {
            whileSwapped(foundPm, 'getPlayerState', function (own) {
                return function (p) {
                    var state = own.apply(this, arguments);
                    var play = p === player && state && state.PlayState;
                    if (play && !(play.PositionTicks > 0) && !play.Failed) { // else read right, or loading-place's
                        play.PositionTicks = start;
                    }
                    return state;
                };
            }, again);
        } else {
            again();
        }
    } finally { // the fix failing after the stop was carried out: still carried out
        if (stopsHeard > before) { // else something besides the flag held it back: the bug told, nothing counted
            if (reload) {
                reload.abandoned = true;
                player.__wcfReload = null;
            }
            applied('stream-stop', 'carried out a Stop Jellyfin set aside ' + (reload ? 'while a stream change loaded' : 'during a stream change'));
        }
    }
}

// A player Jellyfin has stopped (its playbackstop: a Stop, the item's end, or its own stop for another item, picked
// during a change, onPlaybackChanging's): a reload reaching it before its next item's play is left over. Only once
// its play is wrapped (its first playbackstart): the wrapper is what an item's first stream clears it at.
function stoppedNow(player) {
    if (player.__wcfStop) {
        player.__wcfStopped = true;
    }
}

// ------------------------------------------------------------------ stream-stop: a load a stop ended

// Every hls.js the video player is handed (plugin.js v12.4 582), noted on the element it feeds (__wcfHls), from the
// player's first reload on. The next item's play can put its own on the player before an ended load answers (both
// waiting on the first download of hls.js: plugin.js v12.4 554-582; seen live on 12.4, where the ended load's then
// fetched its 30 s of stream unheard and stayed until the page went), and the ended load's is then on the player no
// more. The player keeps its _hlsPlayer through this.
function noteHls(player) {
    if (player.__wcfHlsNoted) {
        return;
    }
    var value = player._hlsPlayer;
    Object.defineProperty(player, '_hlsPlayer', {
        configurable: true,
        enumerable: true,
        get: function () {
            return value;
        },
        set: function (hls) {
            value = hls;
            if (hls && hls.media) {
                hls.media.__wcfHls = hls;
            }
        }
    });
    player.__wcfHlsNoted = true; // once the property is in place
}

// The play of one of Jellyfin's own players (onPlay): an item's first stream ends what a stop left; a reload after a
// stop, or of another item than the stream the player last played (__wcfStream), isn't started.
function stopPlay(streamInfo, play, player) {
    var reloading = isReload(streamInfo), item = streamItem(streamInfo), playing = streamItem(player.__wcfStream);
    if (!reloading) {
        player.__wcfStopped = false;
        player.__wcfReload = null;
    } else if (player.__wcfStopped) {
        if (bug('stream-stop', 'a stream change went on after the player stopped: its new stream was about to play')) {
            return keepLeftOver(player, streamInfo, 'kept a stream change from playing after the player stopped');
        }
    } else if (item && playing && item !== playing && bug('stream-stop', 'a stream change of the item before went on: its stream was about to play over the next one')) {
        return keepLeftOver(player, streamInfo, 'kept a stream change of the item before from playing over the next one');
    }
    player.__wcfStream = streamInfo;
    if (reloading) {
        player.__wcfChoices = streamChoices(player); // as changeStream has just set them for it
    }
    var n = player.__wcfPlays = (player.__wcfPlays || 0) + 1;
    var video = reloading && player.id === 'htmlvideoplayer' ? document.querySelector('.videoPlayerContainer video') : null;
    if (video) {
        attempt('a player\'s play', noteHls, [player]); // failing, only the player's own hls.js is looked at
    }
    var result = play();
    if (!reloading || !result || typeof result.then !== 'function') {
        return result;
    }
    // Ended by a stop while it loads (abandoned): its answer withheld from Jellyfin, which has stopped, and if it plays
    // after all, torn down as Jellyfin's stop does (unless the player has begun another play since). The <video> it
    // loaded on, if the stop took it out of the page, is no later play's (that makes its own): silenced, whether the load plays or fails.
    var reload = player.__wcfReload = { streamInfo: streamInfo, abandoned: false };
    var ended = function () {
        if (player.__wcfReload === reload) {
            player.__wcfReload = null;
        }
        if (reload.abandoned && video && !video.isConnected) {
            attempt('a player\'s play', silence, [video, player]); // failing, as Jellyfin leaves it
        }
        return reload.abandoned;
    };
    return result.then(function (v) {
        if (!ended()) {
            return v;
        }
        if (player.__wcfPlays === n && typeof player.destroy === 'function') {
            try {
                tearDown(player);
            } catch (e) {
                hookFailed('a player\'s play', e); // Jellyfin has stopped: no error for it after that
            }
        }
        return new Promise(noop);
    }, function (e) {
        if (!ended()) {
            throw e;
        }
        return new Promise(noop);
    });
}

// A change left over, not started: its play never answers (an answer would have Jellyfin report it playing). Its
// changeStream and setSrcIntoPlayer have set its tracks and bitrate on the player, made it the player's stream, and
// set the flag: put back as the player had them (after a stop, no stream; else the stream playing, with its tracks
// and bitrate), and the flag cleared (left set, Jellyfin would set aside the player's next stop).
function keepLeftOver(player, streamInfo, what) {
    if (player.streamInfo === streamInfo) {
        player.streamInfo = player.__wcfStopped ? null : player.__wcfStream;
    }
    if (!player.__wcfStopped) {
        putStreamChoices(player, player.__wcfChoices);
    }
    player.isChangingStream = false;
    applied('stream-stop', what);
    return new Promise(noop);
}

function hookStops(pm) {
    if (typeof pm.stop !== 'function') {
        return;
    }
    chainMethod(pm, 'stop', function (stop) {
        return function (player) {
            var p = null;
            try {
                p = player || pm.getCurrentPlayer();
            } catch (e) { /* none known */ }
            stopAsked = p;
            var self = this, args = arguments;
            // the audio player fades out first: its 'stopped' comes as its stop settles
            return afterSettling(function () {
                return stop.apply(self, args);
            }, function () {
                if (stopAsked === p) {
                    stopAsked = null;
                }
            });
        };
    });
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        stopsHeard++;
        if (info && jellyfinPlayer(info.player)) {
            stoppedNow(info.player);
        }
    });
    onPlayerStart(function (player) {
        if (!jellyfinPlayer(player)) {
            return;
        }
        if (onPlay(player, '__wcfStop', stopPlay)) {
            player.__wcfStream = player.streamInfo || null; // its first stream, played before it was wrapped
        }
        player.__wcfChoices = streamChoices(player); // as onPlaybackStarted has just set them
    });
    onTrigger('stopped', onStopped);
}

FIXES['stream-stop'] = function () {
    withPlaybackManager(hookStops);
};
