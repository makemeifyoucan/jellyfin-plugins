// ================================================================== fix: server-wait: not reported
//
// Every web player: Jellyfin restarts while something plays. What is loaded plays on, but once the player needs more:
// - a video converted on the fly (HLS through hls.js) freezes for good, and its saved place goes back to 0. While it
//   starts, the server answers 503, and any answer of 400 or more ends hls.js (bindEventsToHlsPlayer,
//   htmlMediaHelper.js v12.4 275-292), even an error hls.js would have tried again. It then rejects the play, which was
//   answered long ago, so playbackManager never hears of it. The empty player's next progress report says 0;
// - a file played as it is: the browser gives its element up at a 503 (MEDIA_ERR_NETWORK). playbackManager's retry
//   asks the server for another stream, the server refuses that too, and nothing plays (onPlaybackError,
//   playbackmanager.js v12.4 3496-3526; the request's failure goes unheard, 1757). A song stops.
// Here a stream that has started (one still loading is Jellyfin's to refuse) waits for the server, then goes on where it
// was:
// 1. hls.js gets a loader for its segments: its own, whose documented retry (loadPolicy.errorRetry) asks for a segment
//    of this server's again for as long as the server is away. The error never reaches jellyfin-web. A Stop, a seek or
//    another item ends the wait as it ends any load: hls.js aborts its loader.
// 2. An element's network error is kept from jellyfin-web's listener, which would take the subtitles away first
//    (onErrorInternal, htmlMediaHelper.js 112-119), and the stream's address asked for (HEAD) until the server answers.
//    Then the element loads it again from its place, playing unless paused, at its speed. A Stop, or another stream, ends
//    the wait.
// Every failure but the server's being away (serverIsAway) is Jellyfin's to handle, and so is an element's once the
// server is back where the stream can't be taken up at a place: a file converted as it is sent, or HLS played by the
// browser itself.
// Left alone: playlists, which only a Live TV channel asks for again (the server has closed its stream by then), and
// other addresses.
// Not checked after an upgrade: a wait never shows whether Jellyfin would have gone on. Retired by a plugin release
// (FixedIn).
var ASK_EVERY = 2000;
var NO_ANSWER_AFTER = 10000; // a request on a connection that died can hang for minutes; hls.js's own limit, too
var passingOn = false; // an element's error handed on to jellyfin-web
var loadingAgain = null; // the wait whose element loads again, until it has the stream

// No answer (0), a proxy's word for it (502 to 504; Cloudflare's 520 to 530), or Jellyfin's own while it starts (503).
function serverIsAway(status) {
    return !status || (status >= 502 && status <= 504) || (status >= 520 && status <= 530);
}

// The stream one of jellyfin-web's own players plays, once it has started, if it is the current one.
function startedStream(player) {
    var stream = webPlayer(player) && player === currentPlayer(foundPm) && player.streamInfo;
    return stream && stream.started && !stream.ended ? stream : null;
}

// Rule 1. config: the hls.js's the loader is for. shouldRetry hears of each failed try that hasn't timed out, and alone
// decides (hls.js 1.6.16, src/utils/xhr-loader.ts). The first is tried again whatever it was: a conversion that ends
// as the server stops leaves the segment being made without a file, answered 500 (seen live on 12.4, ffmpeg stopped with
// the server as systemd does) or 404 (DynamicHlsController.cs v12.4 1980-1994).
function waitForServer(config) {
    var told = false;
    return {
        maxNumRetry: Infinity, retryDelayMs: ASK_EVERY, maxRetryDelayMs: ASK_EVERY,
        shouldRetry: function (policy, tries, timedOut, response) {
            var player = currentPlayer(foundPm), hls = startedStream(player) && player._hlsPlayer, away = serverIsAway(response.code);
            if (!hls || hls.config !== config || !serverPath(response.url)) {
                return false;
            }
            if (away && !told) {
                told = true;
                applied('server-wait', 'waited for the server to answer (' + response.code + ') with more of a video');
            }
            return away || !tries;
        }
    };
}

function waitingLoader(Loader) {
    return function (config) {
        var loader = new Loader(config);
        beforeMethod(loader, 'load', function (self, args) {
            args[1].loadPolicy.errorRetry = waitForServer(config); // the fragment loader's own copy, its retries taken out
        }, 'a video\'s segment');
        return loader;
    };
}

// Rule 2. A load again that fails, the server gone once more, goes back to waiting: the browser says 4 for it
// (MEDIA_ERR_SRC_NOT_SUPPORTED), having nothing of the stream yet, and pauses the element.
function onMediaError(e) {
    var el = e.target;
    if (passingOn || !el.error) { // an image's, a script's
        return;
    }
    var player = currentPlayer(foundPm), stream = startedStream(player);
    var wait = loadingAgain && loadingAgain.el === el && loadingAgain.stream === stream ? loadingAgain : null;
    if (!stream || (!wait && el.error.code !== 2) || // MEDIA_ERR_NETWORK
        player.isChangingStream || el !== loadElement(player) || !serverPath(el.src)) {
        return;
    }
    e.stopImmediatePropagation();
    wait = wait || { el: el, player: player, stream: stream, plays: false, placed: hasPlace(el) };
    wait.error = el.error;
    wait.wasAway = false;
    askForStream(wait);
}

// Whether el can take its stream up at its place.
function hasPlace(el) {
    var ranges = el.seekable;
    return !/\.m3u8/i.test(el.src) && ranges.length > 0 && ranges.end(ranges.length - 1) >= el.currentTime;
}

// Whether what waits is still the player's: not stopped, given another stream (one on its way included), nor loaded.
function stillWaits(wait) {
    return wait.el.error === wait.error && startedStream(wait.player) === wait.stream && !wait.player.isChangingStream;
}

function askForStream(wait) {
    if (!stillWaits(wait)) {
        return;
    }
    var giveUp = window.AbortController && new window.AbortController(), limit = giveUp && setTimeout(function () {
        giveUp.abort();
    }, NO_ANSWER_AFTER);
    function answered(status) {
        clearTimeout(limit);
        if (stillWaits(wait)) {
            streamAnswered(wait, status);
        }
    }
    window.fetch(wait.el.src, {
        method: 'HEAD',
        cache: 'no-store', // the browser may have the file, and answer for the server
        credentials: wait.el.crossOrigin === 'use-credentials' ? 'include' : 'same-origin', // as the element's requests
        signal: giveUp ? giveUp.signal : undefined
    }).then(function (response) {
        answered(response.status);
    }, function () {
        answered(0);
    });
}

function streamAnswered(wait, status) {
    if (serverIsAway(status)) {
        wait.wasAway = true;
        setTimeout(askForStream, ASK_EVERY, wait);
    } else if (wait.wasAway && status < 400 && wait.placed) {
        loadAgain(wait);
    } else {
        loadingAgain = null;
        passingOn = true;
        wait.el.dispatchEvent(new Event('error'));
        passingOn = false;
    }
}

// Loading takes the speed back to 1x, and a file's audio track back to its first (where the element has the file's
// tracks: Safari, some TVs).
function loadAgain(wait) {
    var el = wait.el, place = el.currentTime, speed = el.playbackRate;
    wait.plays = wait.plays || !el.paused;
    loadingAgain = wait;
    el.autoplay = wait.plays;
    el.src = el.src.split('#')[0]; // loads it; without the place it was opened at (#t=)
    el.currentTime = place; // before anything has loaded, where it will start
    el.playbackRate = speed;
    el.addEventListener('loadedmetadata', function () {
        if (loadingAgain === wait) {
            loadingAgain = null;
            keepAudioTrack(wait);
        }
    }, { once: true });
    if (wait.plays) {
        el.play().catch(noop);
    }
    applied('server-wait', 'went on with a stream at ' + clock(place * 10000000) + ' once the server answered');
}

function keepAudioTrack(wait) {
    var player = wait.player, index = player.audioStreamIndex; // playbackManager's getAudioStreamIndex
    if (player.streamInfo === wait.stream && index != null && player.canSetAudioStreamIndex && player.canSetAudioStreamIndex()) {
        player.setAudioStreamIndex(index);
    }
}

FIXES['server-wait'] = function () {
    withPlaybackManager(noop); // foundPm, for rule 2
    whenSet('Hls', function (Hls) { // jellyfin-web's, set the first time a page needs it (htmlVideoPlayer/plugin.js 127)
        var defaults = Hls.DefaultConfig;
        if (defaults && typeof defaults.loader === 'function' && !defaults.fLoader) {
            defaults.fLoader = waitingLoader(defaults.loader);
        }
    });
    document.addEventListener('error', onMediaError, true); // media errors don't bubble; this runs before the element's
};
