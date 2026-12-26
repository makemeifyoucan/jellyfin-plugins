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
// Here the player waits for the server, then goes on with the same stream where it was:
// 1. hls.js gets a loader for its segments: its own, whose documented retry (loadPolicy.errorRetry) asks for a segment
//    of this server's again for as long as the server is away. The error never reaches jellyfin-web. A Stop, a seek or
//    another item ends the wait as it ends any load: hls.js aborts its loader.
// 2. An element's network error is kept from jellyfin-web's listener, which would take the subtitles away first
//    (onErrorInternal, htmlMediaHelper.js 112-119), and the stream's address asked for (HEAD) until the server answers.
//    Then the element loads it again from its place, playing unless paused, at its speed. A Stop, or another stream, ends
//    the wait.
// The server is away when nothing answers, or 502, 503 or 504 does (a proxy's, while Jellyfin is down). Every other
// failure is Jellyfin's to handle, and so is an element's once the server is back where the stream can't be taken up at
// a place: a file converted as it is sent, or HLS played by the browser itself.
// Left alone: playlists, which only a Live TV channel asks for again (the server has closed its stream by then), and
// other addresses.
// Not checked after an upgrade: a wait never shows whether Jellyfin would have gone on. Retired by a plugin release
// (FixedIn).
var ASK_EVERY = 2000;
var passingOn = false; // an element's error handed on to jellyfin-web

function serverIsAway(status) {
    return [0, 502, 503, 504].indexOf(status) >= 0; // 0: no answer
}

// Rule 1. shouldRetry hears of each failed try that hasn't timed out, and alone decides (hls.js 1.6.16,
// src/loader/xhr-loader.ts).
var WAIT_FOR_SERVER = {
    maxNumRetry: Infinity, retryDelayMs: ASK_EVERY, maxRetryDelayMs: ASK_EVERY,
    shouldRetry: function (policy, tries, timedOut, response) {
        var wait = serverIsAway(response.code) && !!serverPath(response.url);
        if (wait && !tries) {
            applied('server-wait', 'waited for the server to answer (' + response.code + ') with more of a video');
        }
        return wait;
    }
};

function waitingLoader(Loader) {
    return function (config) {
        var loader = new Loader(config);
        beforeMethod(loader, 'load', function (self, args) {
            args[1].loadPolicy.errorRetry = WAIT_FOR_SERVER; // the fragment loader's own copy, its retries taken out
        }, 'a video\'s segment');
        return loader;
    };
}

// Rule 2: a stream of jellyfin-web's own that has started. One still loading is left alone: load() would end its play,
// which jellyfin-web takes for a start (playWithPromise, htmlMediaHelper.js 204-211).
function onMediaError(e) {
    var el = e.target;
    if (passingOn || !el.error || el.error.code !== 2) { // MEDIA_ERR_NETWORK
        return;
    }
    var player = currentPlayer(foundPm), stream = player && player.streamInfo;
    if (webPlayer(player) && el === loadElement(player) && stream && stream.started && !streamEnded(player) && serverPath(el.src)) {
        e.stopImmediatePropagation();
        askForStream({ el: el, error: el.error, player: player, stream: stream, wasAway: false });
    }
}

// Whether what waits is still the player's: not stopped, given another stream (one on its way included), nor loaded.
function stillWaits(wait) {
    var player = wait.player;
    return wait.el.error === wait.error && player === currentPlayer(foundPm) && player.streamInfo === wait.stream &&
        !streamEnded(player) && !player.isChangingStream;
}

function askForStream(wait) {
    if (stillWaits(wait)) {
        window.fetch(wait.el.src, { method: 'HEAD' }).then(function (response) {
            streamAnswered(wait, response.status);
        }, function () {
            streamAnswered(wait, 0);
        });
    }
}

function streamAnswered(wait, status) {
    if (!stillWaits(wait)) {
        return;
    }
    if (serverIsAway(status)) {
        wait.wasAway = true;
        setTimeout(askForStream, ASK_EVERY, wait);
    } else if (wait.wasAway && status < 400 && takesPlace(wait.el)) {
        loadAgain(wait);
    } else {
        passingOn = true;
        wait.el.dispatchEvent(new Event('error'));
        passingOn = false;
    }
}

function takesPlace(el) {
    var ranges = el.seekable;
    return !/\.m3u8/i.test(el.src) && ranges.length > 0 && ranges.end(ranges.length - 1) >= el.currentTime;
}

// Loading takes the speed back to 1x, and a file's audio track back to its first (where the element has the file's
// tracks: Safari, some TVs).
function loadAgain(wait) {
    var el = wait.el, place = el.currentTime, paused = el.paused, speed = el.playbackRate;
    el.autoplay = !paused;
    el.load();
    el.currentTime = place; // before anything has loaded, where it will start
    el.playbackRate = speed;
    el.addEventListener('loadedmetadata', function () {
        keepAudioTrack(wait);
    }, { once: true });
    if (!paused) {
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
