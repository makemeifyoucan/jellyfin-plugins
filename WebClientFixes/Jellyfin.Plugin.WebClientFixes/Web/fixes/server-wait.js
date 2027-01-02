/*
 * The fix server-wait, in parts:
 *   server-wait: what it fixes, its state, and what all the waits share
 *   a video through hls.js: its segments, its playlists, and what the server refuses for good
 *   a file played as it is
 *   a stream gone silent: its connection died without a word
 *   the next item: the queue's, while the server is away
 *   a request held: until the server answers it
 *   the next item, presses meanwhile: Next, Stop, a pick
 *   Play pressed while the server is away; then the hooks
 */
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
// - the queue: a song or an episode that ends then, or a Next, asks once for the next item, is refused, and "Playback
//   Error" ends the queue (nextTrack, 3210-3233, whose playInternal has no second try; onPlaybackRejection, 2436-2452).
//   Seen live with no plugin after 7 s offline;
// - a Live TV channel stops at a restart and after 7 s offline: hls.js asks for its playlist all the time, and
//   bindEventsToHlsPlayer ends that too. After a restart the server no longer has the stream it opened (a 404 for its
//   LiveStreamId from then on: StreamingHelpers.cs v12.4 143-153);
// - a connection that dies without closing (a phone's dead zone, a router restarted) gives no error at all: the song or
//   the file stands still, shown as playing, until the connection works again (25 to 95 s after the signal is back) or
//   the browser gives it up (7 minutes, or never while something between holds it open). jellyfin-web only passes the
//   element's 'waiting' on (htmlAudioPlayer/plugin.js v12.4 344-346), and hls.js waits 120 s for a segment that has
//   begun to come. Seen live with no plugin;
// - Play pressed asks for the items first (playbackmanager.js v12.4 2137-2147). Refused, that leaves the spinner, and no
//   message, for good.
// Here what plays, or is next, waits for the server:
// 1. hls.js gets a loader for its segments and its playlists: its own, whose documented retry (loadPolicy.errorRetry)
//    asks for one of this server's again for as long as the server is away. The error never reaches jellyfin-web. A
//    Stop, a seek or another item ends the wait as it ends any load: hls.js aborts its loader.
// 2. An element's network error is kept from jellyfin-web's listener, which would take the subtitles away first
//    (onErrorInternal, htmlMediaHelper.js 112-119), and the stream's address asked for (HEAD) until the server answers.
//    Then the element loads it again from its place, playing unless paused, at its speed. A Stop, or another stream, ends
//    the wait.
//    For rules 1 and 2, what is paused on a hidden page is asked for no more after a minute, until it is played or the
//    page shown: a tab left so would ask all night.
// 3. What the server refuses once it is there, playbackManager is told of (reportRefusal), so that its own retry plays on
//    from that place. A channel whose stream the server no longer has is opened anew by that retry.
// 4. The next item's requests are held back from jellyfin-web until the server answers them, for five minutes at most
//    ("the next item", below).
// 5. A stream that stands still with nothing more coming for 15 s is asked for again as one with an error is, and hls.js
//    is told that such a segment has timed out ("a stream gone silent", below).
// 6. What a Play asks for first is held in the same way ("Play pressed", below).
// A note says so (jellyfin-web's toast) once playback stands still for it, unless it is paused.
// Every failure but the server's being away (serverIsAway) is Jellyfin's to handle, and so is an element's once the
// server is back where the stream can't be taken up at a place: a file converted as it is sent, or HLS played by the
// browser itself.
// Left alone: other addresses, and a stream still loading.
// Not checked after an upgrade: a wait never shows whether Jellyfin would have gone on. Retired by a plugin release
// (FixedIn).
var ASK_EVERY = 2000;
var SILENT_FOR = 15000, LOOK_EVERY = 5000; // a stream with nothing coming
var NO_ANSWER_AFTER = 10000; // a request on a connection that died can hang for minutes; hls.js's own limit, too
var REST_AFTER = 60000; // what is paused on a hidden page (rests)
var ANSWERS_SOON = 1000;
var pressesHeard = false; // hearPresses
var passingOn = false; // an element's error handed on to jellyfin-web
var stoodStillAt = 0; // when playback last stood still for the server
var ANOTHER_BREAK = 90000; // so long after that, it is another time (a hidden page's timers run once a minute)

// No answer (0), a proxy's word for it (502 to 504, Cloudflare's 520 to 530), or Jellyfin's 503 while it starts. 500 and
// 501 refuse the request itself.
function serverIsAway(status) {
    return !status || status > 501;
}

// A request's status, once it has one: 0 for no answer.
function answerStatus(request) {
    return request.then(function (response) { return response.status; }, function () { return 0; });
}

// The same for a request of the fix's own, given up after NO_ANSWER_AFTER.
function askServer(url, init) {
    var giveUp = new window.AbortController(); // jellyfin-web brings one where the browser has none
    var limit = setTimeout(function () {
        giveUp.abort();
    }, NO_ANSWER_AFTER);
    init.cache = 'no-store'; // the browser may have the file, and answer for the server
    init.signal = giveUp.signal;
    return answerStatus(window.fetch(url, init)).then(function (status) {
        clearTimeout(limit);
        return status;
    });
}

// The current player, if it is one of jellyfin-web's own and its stream has started: one still loading is Jellyfin's to
// refuse (its play is unanswered yet, and nothing could stop the wait).
function startedPlayer() {
    var player = currentPlayer(foundPm);
    return webPlayer(player) && player.streamInfo && player.streamInfo.started && !streamEnded(player) ? player : null;
}

// A failed try for a stream, paused or not. Whether it rests now, asked for again onceWanted: paused on a hidden page, the
// server away for REST_AFTER. wait: what the time is kept on, 0 once the server has answered: a wait, or an hls.js's config.
function rests(wait, paused) {
    var now = Date.now();
    wait.__wcfAwaySince = wait.__wcfAwaySince || now;
    return document.hidden && paused && now - wait.__wcfAwaySince >= REST_AFTER;
}

// fn(), once el is played, or the page shown (shownToo). Returns what does so at once.
function onceWanted(el, shownToo, fn) {
    var over = function () {
        el.removeEventListener('play', over);
        document.removeEventListener('visibilitychange', shown);
        fn();
    };
    var shown = function () {
        if (!document.hidden) {
            over();
        }
    };
    el.addEventListener('play', over);
    if (shownToo) {
        document.addEventListener('visibilitychange', shown);
    }
    return over;
}

// Playback stands still for the server, said at each try: noted at the first, by jellyfin-web's toast (Dashboard.alert
// with a text, dashboard.js v12.4 174-179). Not of what is paused: it won't go on by itself.
function standsStill(paused) {
    var now = Date.now(), another = now - stoodStillAt > ANOTHER_BREAK;
    if (paused) {
        return;
    }
    stoodStillAt = now;
    if (another) {
        noteToUser('Connection lost. Playback goes on by itself when it is back.');
    }
}

function noteToUser(text) {
    if (window.Dashboard && typeof window.Dashboard.alert === 'function') {
        window.Dashboard.alert(text);
    }
}

// ------------------------------------------------------------------ server-wait: a video through hls.js

// Rule 1. config: the hls.js's the loader is for. shouldRetry hears of each failed try that hasn't timed out, and alone
// decides (hls.js 1.6.16, src/utils/xhr-loader.ts). A refusal is asked for once more: a server that stops, its
// conversions first, answers 500 for the segment being made (seen live on 12.4, ffmpeg stopped with it as systemd does)
// or 404 (DynamicHlsController.cs v12.4 1980-1994). loader: hls.js counts a segment's 120 s from its first try, so that
// the one that comes after a longer wait would be cut off at its first byte: each try has its own.
function waitForServer(config, loader) {
    var told = false, refused = 0;
    return {
        maxNumRetry: Infinity, retryDelayMs: ASK_EVERY, maxRetryDelayMs: ASK_EVERY,
        shouldRetry: function (policy, tries, timedOut, response) {
            var player = playerOf(config);
            if (!player) {
                return false;
            }
            loader.stats.loading.start = window.performance.now();
            if (!serverIsAway(response.code)) {
                config.__wcfAwaySince = 0;
                refused++;
                if (refused < 2) {
                    return true;
                }
                reportRefusal(player, response.code);
                return false;
            }
            refused = 0;
            if (restsUnwanted(player)) {
                return false; // its loader is gone
            }
            if (!told) {
                told = true;
                applied('server-wait', 'waited for the server to answer (' + response.code + ') with more of a video');
            } else if (runDry(player)) {
                standsStill(loadElement(player).paused);
            }
            return true;
        }
    };
}

// The current player, if config is its hls.js's.
function playerOf(config) {
    var player = startedPlayer(), hls = player && player._hlsPlayer;
    return hls && hls.config === config ? player : null;
}

// At a try of a player's hls.js that failed or timed out: whether it loads nothing more until the player is wanted again.
// Its stopLoad ends all its loaders, and startLoad goes on from the place, as jellyfin-web has it do after an error
// (htmlMediaHelper.js v12.4 314).
function restsUnwanted(player) {
    var hls = player._hlsPlayer, el = loadElement(player);
    if (!el || !rests(hls.config, el.paused)) {
        return false;
    }
    onceWanted(el, true, function () {
        if (player._hlsPlayer === hls) {
            hls.startLoad(el.currentTime);
        }
    });
    hls.stopLoad();
    return true;
}

// Whether a player has nothing more to play (readyState under HAVE_FUTURE_DATA).
function runDry(player) {
    var el = loadElement(player);
    return !!el && el.readyState < 3;
}

// A loader for hls.js's segments, or its playlists. The first one, 'manifest', is asked for before anything plays: its
// failure is Jellyfin's.
function waitingLoader(Loader) {
    return function (config) {
        var loader = new Loader(config);
        beforeMethod(loader, 'load', function (self, args) {
            if (args[0].type !== 'manifest' && serverPath(args[0].url)) {
                // the segment and playlist loaders' own copy, its retries taken out
                args[1].loadPolicy.errorRetry = waitForServer(config, self);
                if (args[0].frag) { // a playlist, short, has 20 s for all of it
                    timeOutSilence(self, config);
                }
                beforeMethod(args[2], 'onSuccess', function () { // the callbacks of this load alone
                    config.__wcfAwaySince = 0;
                }, 'a video\'s segment');
            }
        }, 'a video\'s segment');
        beforeMethod(loader, 'loadtimeout', function (self) { // a try that a dead connection swallowed: its loader hears no more
            var player = playerOf(config);
            if (player && serverPath(self.context.url)) {
                restsUnwanted(player);
            }
        }, 'a video\'s segment');
        return loader;
    };
}

// A segment gone silent. hls.js's own limits are for a segment's first byte (10 s) and for all of it (120 s): one that has begun to
// come, and stops, is given up through its own way for the second (loadtimeout, hls.js 1.6.16 src/utils/xhr-loader.ts),
// and asked for again on another connection. A timer runs while a segment is on its way, on a hidden page too: a phone's
// screen is locked while it plays.
function timeOutSilence(loader, config) {
    var had = 0, since = 0;
    var timer = setInterval(function () {
        var stats = loader.stats;
        if (!loader.callbacks || !stats || stats.loading.end) { // destroyed, or loaded
            clearInterval(timer);
        } else if (stats.loaded !== had) {
            had = stats.loaded;
            since = Date.now();
        } else if (had && Date.now() - since >= SILENT_FOR && playerOf(config)) {
            since = Date.now();
            loader.loadtimeout();
        }
    }, LOOK_EVERY);
}

var REFUSAL_SETTLES = 100; // jellyfin-web has ended hls.js by then, and the element has said it is at 0

// Rule 3. jellyfin-web ends hls.js at the refusal, and rejects a play that was answered long ago (reject,
// htmlMediaHelper.js v12.4 283-289): the picture stands at 0:00, with no word. So playbackManager is told, as
// onErrorInternal tells it of a failure after the start (112-119), unless jellyfin-web has done so by then (its PR 8958).
// It then plays on through its own retry (onPlaybackError), or gives its message: at the user's next play if they had
// paused, since that retry plays.
function reportRefusal(player, code) {
    var stream = player.streamInfo, hls = player._hlsPlayer, el = loadElement(player), place = el ? el.currentTime : 0, paused = !!el && el.paused;
    var still = function () {
        return player.streamInfo === stream && !player.isChangingStream && player._hlsPlayer === hls && !hls.media && !stream.__wcfErrorHeard;
    };
    var tell = function () {
        if (still()) {
            applied('server-wait', 'told Jellyfin that the server refused more of a video, for it to try again');
            window.Events.trigger(player, 'error', [{ type: 'SERVER_ERROR' }]);
        }
    };
    setTimeout(function () {
        if (!still()) {
            return;
        }
        if (stream.liveStreamId) {
            if (code === 404) { // refused otherwise, the server still has it, and its tuner
                openAnew(player, stream);
            }
        } else if (el && !player.currentTime()) {
            // The emptied player says 0, where the retry would start and a stop would be reported (getCurrentTicks, 2272).
            // An empty element keeps a time it is given, until a stream loads in it or a seek (letPlaceGo).
            el.currentTime = place;
        }
        if (paused && el.paused) {
            el.addEventListener('play', tell, { once: true });
        } else {
            tell();
        }
    }, REFUSAL_SETTLES);
}

// The retry asks for the stream the server had opened (1717, 1757), which it has no more after a restart: with no
// LiveStreamId it opens the channel anew. And it takes the picture as it is again only for a stream that isn't a retry's
// already (by its address, 3505-3523). An M3U channel gets the same id again: what is noted of the old one (opening) goes.
// Its media source keeps the id, for a stop's report (2221) to close the channel should it have been opened by then.
// Once a minute: a channel that fails as often is Jellyfin's to give up.
function openAnew(player, stream) {
    var now = Date.now();
    if (now - (player.__wcfOpenedAnew || 0) > 60000) {
        player.__wcfOpenedAnew = now;
        stream.liveStreamId = stream.__wcfLive = null;
        stream.url = stream.url.replace(/&(TranscodeReasons|Allow(Video|Audio)StreamCopy)=[^&]*/gi, '');
    }
}

// ------------------------------------------------------------------ server-wait: a file played as it is

// Rule 2. The stream keeps its wait until it has loaded again: a load that fails, the server gone once more, goes back to
// waiting. The browser says 4 for it (MEDIA_ERR_SRC_NOT_SUPPORTED), having nothing of the stream yet.
function onMediaError(e) {
    var el = e.target;
    if (passingOn || !el.error) { // an image's, a script's
        return;
    }
    var player = startedPlayer(), stream = player && player.streamInfo;
    if (!stream || player.isChangingStream || el !== loadElement(player) || !serverPath(el.src)) {
        return;
    }
    var wait = stream.__wcfWait;
    if (!wait && el.error.code !== 2) { // MEDIA_ERR_NETWORK
        return;
    }
    e.stopImmediatePropagation();
    askForStream(newWait(player, el));
}

// What waits for the server, on its stream; one before it is over. Until its stream has loaded again, it has no places to
// go to, and is known by the wait before. silent: the look at it (lookAt), for a stream gone silent.
function newWait(player, el, silent) {
    var stream = player.streamInfo, before = stream.__wcfWait;
    return (stream.__wcfWait = {
        el: el, player: player, stream: stream, placed: before ? before.placed : hasPlace(el),
        error: el.error, silent: silent || null, refused: false,
        wasAway: !!(before && before.silent), // its connection given up at last
        plays: !!(before && before.plays), // for an error 4 (isPaused)
        wake: null // what asks again at a Play
    });
}

// Whether what waits is paused, for its element's pause after an error 4 isn't the user's: Chromium pauses it, and a Play
// then fires no 'play' and does nothing. There the wait tells what was asked last (plays, hearPresses).
function isPaused(wait) {
    return wait.error && wait.error.code === 4 ? !wait.plays : wait.el.paused;
}

// Every play and pause called on what loads again, from its first load on: only then can an error 4 be a wait's.
function hearPresses() {
    if (pressesHeard) {
        return;
    }
    pressesHeard = true;
    ['play', 'pause'].forEach(function (name) {
        beforeMethod(window.HTMLMediaElement.prototype, name, function (el) { // on the class: app-autoplay is there too
            var player = startedPlayer(), wait = player && player.streamInfo.__wcfWait;
            if (wait && wait.el === el) {
                wait.plays = name === 'play';
                if (wait.plays && wait.wake) {
                    wait.wake();
                }
            }
        }, 'a ' + name + ' while the server is away');
    });
}

// Whether el can take its stream up at its place.
function hasPlace(el) {
    var ranges = el.seekable;
    return !/\.m3u8/i.test(el.src) && ranges.length > 0 && ranges.end(ranges.length - 1) >= el.currentTime;
}

// Whether stream is still what player plays: not stopped, nor given another (one on its way included).
function stillPlays(player, stream) {
    return startedPlayer() === player && player.streamInfo === stream && !player.isChangingStream;
}

// Whether what waited doesn't any more: loaded, or, gone silent, with something to play again. Its stream is then free for
// another.
function waitOver(wait) {
    if (wait.stream.__wcfWait !== wait) {
        return true;
    }
    if (stillPlays(wait.player, wait.stream) && wait.el.error === wait.error && !(wait.silent && !runDry(wait.player))) {
        return false;
    }
    wait.stream.__wcfWait = null;
    return true;
}

function askForStream(wait) {
    if (waitOver(wait)) {
        return;
    }
    askServer(wait.el.src, {
        method: 'HEAD',
        credentials: wait.el.crossOrigin === 'use-credentials' ? 'include' : 'same-origin' // as the element's requests
    }).then(function (status) {
        if (!waitOver(wait)) {
            streamAnswered(wait, status);
        }
    });
}

function askOnceWanted(wait, shownToo) {
    wait.wake = onceWanted(wait.el, shownToo, function () {
        wait.wake = null;
        askForStream(wait);
    });
}

function streamAnswered(wait, status) {
    var waited = wait.wasAway || wait.silent, away = serverIsAway(status), refused = !away && status >= 400;
    // One that can't be taken up at its place is Jellyfin's to start again, as another: only slow, for all that is known,
    // it has four times as long.
    var left = wait.silent && !away ? silenceLeft(wait.silent, wait.placed || wait.wasAway || refused ? 1 : 4) : 0;
    if (!away) {
        wait.__wcfAwaySince = 0;
    }
    if (away) {
        if (waited) {
            standsStill(isPaused(wait));
        }
        wait.wasAway = true;
        if (rests(wait, isPaused(wait))) {
            askOnceWanted(wait, true);
        } else {
            setTimeout(askForStream, ASK_EVERY, wait);
        }
    } else if (refused && wait.silent && !wait.refused) { // asked for once more, as a segment is (waitForServer)
        wait.refused = true;
        setTimeout(askForStream, ASK_EVERY, wait);
    } else if (left > 0) {
        setTimeout(askForStream, Math.max(left, ASK_EVERY), wait);
    } else if (waited && status < 400 && wait.placed) {
        loadAgain(wait);
    } else if (waited && isPaused(wait)) { // Jellyfin's retry plays: once the user does
        askOnceWanted(wait, false);
    } else {
        wait.stream.__wcfWait = null;
        if (wait.silent) {
            lookLonger(wait.silent); // Jellyfin takes its time
        }
        if (!wait.error) { // jellyfin-web makes nothing of an element's 'error' without one
            window.Events.trigger(wait.player, 'error', [{ type: 'NETWORK_ERROR' }]);
            return;
        }
        passingOn = true;
        wait.el.dispatchEvent(new Event('error'));
        passingOn = false;
    }
}

// Loading takes the speed back to 1x, and a file's audio track back to its first (where the element has the file's
// tracks: Safari, some TVs).
function loadAgain(wait) {
    var el = wait.el, place = el.currentTime, speed = el.playbackRate;
    hearPresses();
    wait.plays = el.autoplay = !isPaused(wait);
    el.src = el.src.split('#')[0]; // loads it; without the place it was opened at (#t=)
    el.currentTime = place; // before anything has loaded, where it will start
    el.playbackRate = speed;
    el.addEventListener('loadedmetadata', function () {
        wait.stream.__wcfWait = null;
        keepAudioTrack(wait);
    }, { once: true });
    if (wait.silent) { // should this load go silent too
        lookLonger(wait.silent);
        wait.silent = null;
    }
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

// ------------------------------------------------------------------ server-wait: a stream gone silent

// For a file played as it is. From the element's 'waiting' on, it is looked at until it goes on: standing still at one
// place, dry, with nothing coming (no 'progress', which browsers fire as data comes) for SILENT_FOR, its stream is asked
// for as after an error (rule 2), and loaded again once the server answers, with nothing having come for as long.
// (Media3's StuckPlayerDetector goes by the same: neither the place nor the buffer changed.) A slow stream is left alone,
// however slow.
// Loading again throws away a request the server may only be slow to answer (a disk spinning up, a file from a cloud):
// each time it has, without the stream going on since, the next is given twice as long.
// It is looked at on a hidden page too (a phone's screen is locked while it plays), where timers may run once a minute:
// the time is the clock's, and two looks at least, as a phone that slept has had nothing in that time.
function onStandstill(e) {
    var player = startedPlayer(), el = e.target;
    if (!player || el !== loadElement(player) || !serverPath(el.src) || /\.m3u8/i.test(el.src) || foundPm.syncPlayEnabled) {
        return;
    }
    // One look for all of a stream's life: { player, el, stream, at: its place, since: when it last moved or something
    // came, looks: since then, silences: loads that brought nothing, on: looking }
    var stream = player.streamInfo, w = stream.__wcfLook;
    if (!w || w.stream !== stream) { // a stream made from another has a copy of its properties
        w = stream.__wcfLook = { player: player, el: el, stream: stream, silences: 0 };
    }
    if (w.on) {
        return;
    }
    w.on = true;
    lookAfresh(w);
    var came = function () { lookAfresh(w); };
    var look = function () {
        if (lookAt(w)) {
            setTimeout(look, LOOK_EVERY);
        } else {
            w.on = false;
            el.removeEventListener('progress', came);
        }
    };
    el.addEventListener('progress', came);
    setTimeout(look, LOOK_EVERY);
}

function lookAfresh(w) {
    w.at = w.el.currentTime;
    w.since = Date.now();
    w.looks = 0;
}

// Afresh, for twice as long.
function lookLonger(w) {
    w.silences++;
    lookAfresh(w);
}

// How much longer (ms) a stream is let be: times as long as it is given.
function silenceLeft(w, times) {
    return SILENT_FOR * Math.pow(2, w.silences) * times - (Date.now() - w.since);
}

// Whether to go on looking. Paused, it is looked at again from the 'waiting' of the user's Play.
function lookAt(w) {
    var dry = runDry(w.player), moved = w.el.currentTime !== w.at, wait = w.stream.__wcfWait;
    if (!stillPlays(w.player, w.stream) || w.el.paused || w.el.error) {
        return false;
    }
    if (moved && !dry) { // it goes on
        w.silences = 0;
        return false;
    }
    if (moved || !dry) {
        lookAfresh(w);
        return true;
    }
    w.looks++;
    if (!(wait && wait.silent) && w.looks > 1 && silenceLeft(w, 1) <= 0) { // not asked for already
        askForStream(newWait(w.player, w.el, w));
    }
    return true;
}

// ------------------------------------------------------------------ server-wait: the next item

// nextTrack (at an item's end too), previousTrack and setCurrentPlaylistItem ask the server for the item as they
// stop what plays (getItem, playbackmanager.js v12.4 2681): the first request of theirs whose failure ends the play
// (onPlaybackRejection). A song's play then asks for its album (3036) and for its stream's kind (HEAD,
// htmlAudioPlayer/plugin.js v12.4 74-86), whose failures end it too. Each is held: while the server is away
// jellyfin-web hears nothing of it, and it is asked for again, every two seconds and at once when the browser is back
// online, until the server answers it (with a refusal, too: Jellyfin's to handle). It is known where playbackManager
// chooses the item's player, in the turn it asks in (onPlayChosen): a play of one of the queue's entries.
// 1. Whatever is played while a request is held (another move, the same one again, a pick) takes its place, from there
//    on: the held one is never answered. The player holds nothing by then, which Jellyfin can't leave for something
//    else (onPlaybackChanging throws, 3617), so it isn't the current one for that turn (letPlayPass). What doesn't get
//    there leaves the wait alone: a photo or a book (playOther, 2343), a pick the server didn't answer for. Once
//    it waits, an answer that comes while a pick is on its way (its intros, a bitrate test) is left, for PLAY_SETTLES at
//    most: its item would load under the pick, and that throw then lose it.
//    A web trailer, no item of the server's, isn't asked about there (getPlayer, 3059-3065): it ends the wait at once.
// 2. Next once it waits, for the same entry, only asks at once. After an entry picked in the queue, or with presses owed
//    already, it is counted from what waits (next-twice).
// 3. A theme song leaves what is held alone, as it does what plays (themeMediaPlayer.js v12.4 22-26).
// 4. A Stop ends the wait, and so does leaving the video page during an episode's: Jellyfin's own stop there fails, the
//    player holding nothing (video/index.js v12.4 1591, on to playbackmanager.js 1004). Before the request has failed
//    they are only noted: it may be answered yet, and is Jellyfin's then. The player, left with nothing, is let go as a
//    Stop does it (stopEmpty), or nothing could be played after it.
// 5. After five minutes, by the clock (a phone may have slept through them), Jellyfin has a refusal, and gives its
//    message.
// 6. An entry taken out of the queue meanwhile gives way to the queue's next one; the presses counted from it are
//    dropped (next-twice): counted from another entry, a Previous would go back to the song that played. Any other
//    change of the queue leaves what waits alone, as it does what loads: it plays, and the queue goes on from its new
//    place.
// Left to Jellyfin:
// - a server that goes away between an episode's or a film's request and the ones that follow (PlaybackInfo, by
//   XMLHttpRequest, and the stream), or between a song's last one and its stream: under a second;
// - a move from another plugin's player, or in a SyncPlay group; theme media's own;
// - a pick lost to the queue's item, as without this fix: that item's first request was only slow, or the pick took
//   longer than PLAY_SETTLES;
// - with next-stop off, a Stop so soon after a Next that no player is chosen yet: its message comes.
var NEXT_WAITS_FOR = 300000;
// The last move, until its request is answered: { item, player, at, drop: lets go of its request, once it is asked for
// (in this turn), waits: its request has failed, quiet: the spinner was hidden, ask: asks again, answered: called as its
// request is, over: a Stop came, albumAsked: a song's album was asked for, refusals: in
// a row, the server there }
var heldMove = null;
var moveAnsweredAt = 0; // when the last one was: it loads from there on
var loadingMove = null; // the last move, its last request answered: until its item starts, a song's next one is held as well
var leftEmpty = null; // a player whose stop is under way, to be let go after it (stopEmpty)
// The plays on their way: { at, asked: their first requests, giveUp: of those, and while they are held, as heldMove's: drop,
// waits, quiet, ask, answered, refusals }
var picks = [];

// Where a player is chosen for a play of item (onPlayChosen).
function itemChosen(pm, item) {
    var player = currentPlayer(pm), queue = pm._playQueueManager;
    if (heldMove) {
        dropMove();
        if (player && player === heldMove.player && !player.streamInfo) {
            letPlayPass(pm, player, item);
        }
    }
    heldMove = loadingMove = leftEmpty = null;
    picks = picks.filter(function (pick) { return pick.drop; });
    if (pm.syncPlayEnabled || !queuedPlayer(player) || themeStream({ item: item }) || queue.getPlaylist().indexOf(item) < 0) {
        return;
    }
    var move = heldMove = { item: item, player: player, at: Date.now(), answered: function () {
        heldMove = null;
        loadingMove = item.MediaType === 'Audio' ? move : null;
        moveAnsweredAt = Date.now();
    } };
    Promise.resolve().then(function () {
        if (!move.drop && heldMove === move) {
            heldMove = null; // a channel: nothing is asked for it
        }
    });
}

// Rule 1: not the current player for this turn, in which playbackManager reads it (2640). For an item that plays in
// another player, this one is torn down, as Jellyfin's own stop would then (3626-3631).
function letPlayPass(pm, player, item) {
    pm._currentPlayer = null;
    Promise.resolve().then(function () {
        pm._currentPlayer = pm._currentPlayer || player;
    });
    if (!player.canPlayMediaType(item.MediaType)) {
        attempt('a player\'s play', tearDown, [player]);
    }
}

// The held request is never answered. next-stop, after a Stop, keeps that item's next play from starting, taking it for
// this one.
function dropMove() {
    if (heldGap && heldGap.item === heldMove.item.Id) {
        heldGap = null;
    }
    if (heldMove.drop) {
        heldMove.drop();
    }
}

// Nothing goes on after the held request. A song's HEAD comes once the player has its stream: nothing of it has loaded.
function endMoveWait(pm) {
    var player = heldMove.player, stream = player.streamInfo;
    if (stream && !stream.started && streamItem(stream) === heldMove.item.Id) {
        player.streamInfo = null;
    }
    dropMove();
    heldMove = null;
    hideSpinner();
    stopEmpty(pm, player);
}

// Rule 4: the player that holds nothing let go, unless something else has seen to it (next-stop). While Jellyfin's own stop
// of it is under way (the audio player's fade-out), once that has ended.
function stopEmpty(pm, player) {
    if (player !== currentPlayer(pm)) {
        return;
    }
    if (player.streamInfo || !listening(player, 'stopped')) {
        leftEmpty = player;
    } else {
        tellStopped(pm, player);
    }
}

// Whether url asks for item, or for one of its versions, itself.
function asksForItem(url, item) {
    var asked = /\/Items\/([^/?]+)(\?|$)/.exec(url);
    return !!asked && [item].concat(item.MediaSources || []).some(function (i) { return idOf(i.Id) === idOf(asked[1]); });
}

// Whether a request is one a song's play makes after its item's: its album's, or its stream's HEAD.
// The album's page asks for it too, with the same call: that one comes in an event of the page's (viewshow: reload,
// itemDetails/index.js v12.4 1932-1943), a song's in none, or in a request's (no node), and once.
function asksForSong(method, url, move) {
    var song = move.item, event = window.event, stream;
    if (method === 'HEAD') {
        stream = /\/Audio\/([^/?]+)\//i.exec(url);
        return !!stream && idOf(stream[1]) === idOf(song.Id);
    }
    if (method !== 'GET' || !song.AlbumId || move.albumAsked || (event && event.target && event.target.nodeType)) {
        return false;
    }
    return asksForItem(url, { Id: song.AlbumId });
}

// At each fetch (onFetchResult): the move's request, answered once the server has answered it.
function holdNextItem(input, init, result, send) {
    var move = heldMove || loadingMove;
    if (!move || move.drop || typeof input !== 'string') {
        return undefined;
    }
    var method = fetchMethod(input, init);
    if (heldMove ? method !== 'GET' || !asksForItem(input, move.item) : !asksForSong(method, input, move)) {
        return undefined;
    }
    move.albumAsked = move.albumAsked || (!heldMove && method === 'GET');
    heldMove = move;
    loadingMove = null;
    return answerOnceBack(move, result, send);
}

// ------------------------------------------------------------------ server-wait: a request held

function answerOnceBack(held, result, send) {
    held.waits = held.quiet = false;
    held.refusals = 0;
    return new Promise(function (resolve) {
        waitForAnswer(held, result, send, resolve);
    });
}

function noAnswer() {
    return Promise.reject(new TypeError('no answer from the server'));
}

// A request's tries: the first (a play's can be given up), and the last two after it. More that hang would fill the browser's
// few connections to the server.
function triesOf(held, first, send) {
    var open = [], firstGone = held.giveUp;
    return {
        make: function () {
            var t = { giveUp: new window.AbortController() };
            if (open.length > 1) {
                open.shift().giveUp.abort();
            }
            open.push(t);
            return (t.sent = send(t.giveUp.signal));
        },
        end: function (answer) {
            open.forEach(function (t) {
                if (t.sent !== answer) {
                    t.giveUp.abort();
                }
            });
            if (firstGone && answer !== first) {
                firstGone.abort();
            }
        },
        givenUp: function (asked) {
            return asked === first && !!firstGone && firstGone.signal.aborted;
        }
    };
}

// Said, and hidden once: another page's own spinner stays. silent: refused by its silence. A blip gets no note.
function noteRefusal(held, silent) {
    if (!held.waits && !silent) {
        return;
    }
    if (!held.quiet && !held.item) {
        stoodStillAt = 0; // a press is answered with the note, however soon after the last one
    }
    standsStill();
    if (!held.quiet && (!held.item || held.item.MediaType === 'Audio')) {
        hideSpinner(); // the pages are the user's meanwhile
    }
    held.quiet = true;
}

// A play's first requests, if more than some, are given up: hanging, they leave the browser few of its six connections to a
// server, or none for the next ones.
function giveUpFirst(held, some) {
    if (held.drop && held.asked && held.asked.length > some) { // not once answered: they are being read
        held.giveUp.abort();
    }
}

// Whether the server is there, for one more try within the time.
function serverThere(held) {
    giveUpFirst(held, 4); // or it couldn't be asked
    return askServer(window.ApiClient.getUrl(SERVER_THERE), {}).then(function (status) {
        var there = !serverIsAway(status) && !held.over && Date.now() - held.at < NEXT_WAITS_FOR;
        if (!there) {
            giveUpFirst(held, 1);
            held.refusals = 0;
        }
        return there;
    });
}

// Whether a try that has ended so is to be waited on (a promise). A proxy's refusal can be of this request alone (one that
// takes the server longer than the proxy waits), so the second one in a row with the server there is Jellyfin's.
function stillAway(held, status) {
    if (!status) {
        held.refusals = 0;
    }
    if (!status || !serverIsAway(status)) {
        return Promise.resolve(!status);
    }
    return serverThere(held).then(function (is) {
        if (!is || ++held.refusals < 2) {
            return true;
        }
        held.waits = true; // heard as a late answer is
        return false;
    });
}

// What is said as a wait ends, here and in outOfTime: Jellyfin has a message for the queue's item, and none for a play.
function answerLate(held, tries, refusal) {
    if (!refusal) {
        applied('server-wait', 'waited for the server to answer with ' + (held.item ? 'the next item' : 'what was picked') + ', asked ' + tries + ' times');
    } else if (!held.item) {
        hideSpinner();
        noteToUser('The server took too long to find what to play. Press Play again, or pick less at once.');
    }
}

function outOfTime(held) {
    if (!held.item) {
        noteToUser('No connection for five minutes. Press Play again once it is back.');
    }
    return noAnswer();
}

// held: heldMove, or a play ("Play pressed", below), which has no item. A request can hang for minutes on a connection
// that died (a phone's signal gone), or a server take long over it (one just started, a big library's Shuffle). So whether
// the server is there is asked by itself (SERVER_THERE): once the request has had ten seconds, and beside each try after a
// refusal. If not, that is a refusal. If it is, the request has its time, from the last part of it that came, and is then
// made again, on a connection that works, for twice as long. An answer still counts if it comes, from the first or the
// last two tries. What a proxy refuses with the server there: stillAway.
function waitForAnswer(held, first, send, resolve) {
    var isPick = !held.item, last = first, tries = 1, patience = NO_ANSWER_AFTER, timer = null, silence = null, all = triesOf(held, first, send);
    var end = function (answer) {
        [timer, silence].forEach(clearTimeout);
        window.removeEventListener('online', ask);
        last = held.ask = held.drop = held.partCame = null;
        all.end(answer);
        if (answer) {
            held.answered();
            resolve(answer);
        }
    };
    var ask = function () {
        tries++;
        listen(last = all.make());
    };
    var askIfThere = function (then) {
        var asked = last;
        serverThere(held).then(function (is) {
            (is && asked === last ? then : heard)(asked, null, true); // heard too when over, or asked again since: nothing
        });
    };
    var askLater = function () {
        [timer, silence].forEach(clearTimeout);
        timer = setTimeout(function () {
            ask();
            clearTimeout(silence);
            silence = setTimeout(askIfThere, ANSWERS_SOON, giveTime); // a refusal is quicker
        }, ASK_EVERY);
    };
    var refused = function (silent) {
        noteRefusal(held, silent);
        patience = NO_ANSWER_AFTER;
        held.waits = true;
        held.ask = ask;
        askLater();
    };
    var heard = function (asked, status, away) {
        if (!last || (away && asked !== last)) {
            return; // over, or asked again since
        }
        if (away && held.over) {
            endMoveWait(foundPm);
        } else if (!away && held.waits && !isPick && pickComing()) {
            held.at += ASK_EVERY; // not the server's time
            askLater();
        } else if ((away || held.waits) && Date.now() - held.at > NEXT_WAITS_FOR) {
            end(outOfTime(held));
        } else if (away) {
            refused(status === null);
        } else if (!held.waits) {
            end(asked);
        } else if (isPick || !attempt('the queue', queueMovedOn, [foundPm, held])) {
            answerLate(held, tries, serverIsAway(status)); // refused: Jellyfin's now
            end(asked);
        }
    };
    var giveTime = function () {
        clearTimeout(silence);
        silence = setTimeout(function () {
            patience *= 2;
            askIfThere(ask);
        }, patience);
    };
    var listen = function (asked) {
        clearTimeout(timer);
        giveTime();
        answerStatus(asked).then(function (status) {
            if (last && (status || (asked === last && !all.givenUp(asked)))) {
                stillAway(held, status).then(heard.bind(null, asked, status));
            }
        });
    };
    window.addEventListener('online', ask); // from the start: a request that hangs says nothing
    held.partCame = giveTime;
    held.drop = isPick ? function () { end(noAnswer()); } : end;
    listen(first);
}

// Once the server is back, rule 6: whether the queue goes on to another entry.
function queueMovedOn(pm, move) {
    var queue = pm._playQueueManager;
    if (queue.getPlaylist().indexOf(move.item) >= 0) {
        return false;
    }
    if (queue.getNextItemInfo()) {
        dropMove();
        moveQueue(pm, 'nextTrack', move.player);
    } else {
        endMoveWait(pm);
    }
    return true;
}

// ------------------------------------------------------------------ server-wait: the next item, presses meanwhile

// Rule 2: whether a Next goes no further.
function nextWhileHeld(pm, player) {
    if (!asksAgain(pm, 'nextTrack', player)) {
        return false;
    }
    if (on['early-pause']) {
        earlyPauseAsk(pm, 'nextTrack', player); // a Pause before it is over, as at any Next
    }
    heldMove.ask();
    return true;
}

// Rule 4.
function stopWhileHeld(pm, stop) {
    var move = heldMove;
    move.over = true;
    if (!move.waits) {
        return stop();
    }
    dropMove();
    return afterSettling(stop, function () {
        if (heldMove === move) {
            endMoveWait(pm);
        }
    });
}

// ------------------------------------------------------------------ server-wait: Play pressed while the server is away

// playbackManager.play asks the server for the items (an album's, an artist's, an episode's season) before it stops or
// changes anything, in the turn it is called in (playbackmanager.js v12.4 2115-2147), 40 at a time where the page names
// them (getItems.ts 38-76). Those requests are held as the next item's is, as one, with the same note and limit; what
// plays meanwhile plays on. So are those made ahead of play: jellyfin-web asks for a playlist's songs, a filtered list or
// an instant mix first (pressAsks), and filtered-play whether the server is there.
// 1. A newer play ends the wait (not a theme song's), and so does a Stop: the play is refused then. Not the stop
//    jellyfin-web makes of its theme song as the page is left (stopsTheme).
// 2. The queue's next item, held at the same time, waits for this one (pickComing): something picked comes first.
// Left to Jellyfin: theme media, another plugin's plays (their mark in aspectRatio: "a number for each play"), another
// device's player, a SyncPlay group, a play's later requests, and a play whose items the page has (a film's or a song's
// own page), which gets Jellyfin's message.
var playMade = null; // the play being made, in its own turn
var asking = null; // the play that the request being made is for
var themeOwner = false; // whether jellyfin-web has a theme song to stop (its currentOwnerId)
var menuEntry = null, menuClosing = null; // the last click's, if on one; its end
var MENU_CLOSES = 2000; // a menu's entry is acted on by then
var appAsks = false; // whether the Android app calls playbackManager
var PLAY_FROM_HERE = 'playallfromhere';
var INSTANT_MIX = /\/InstantMix\b/i;

function playPicked(pm, options, play) {
    if (themePlay(options)) {
        if (heldMove) {
            // A page opened while the queue waits. Answered as played, its end would stop the queue; refused, nothing hears it.
            return new Promise(noop);
        }
        var theme = play();
        if (theme && typeof theme.then === 'function') {
            theme.then(function () {
                themeOwner = true;
            }, noop);
        }
        return theme;
    }
    var picked = options && options.items && options.items[options.startIndex || 0];
    takeMenuEntry(PLAY_FROM_HERE); // this was it
    if (heldMove && picked && !picked.Id) { // a web trailer
        attempt('playbackManager.play', endMoveWait, [pm]);
    }
    if (dropPicks() && !playsHere(pm)) {
        hideSpinner(); // a play on another device shows none, and hides none
    }
    var settled = function () {
        if (pick.drop) {
            pick.drop();
        }
        picks = picks.filter(function (p) { return p !== pick; });
    };
    var pick = startPick();
    var result = (options && options.aspectRatio && !numberIn(options.aspectRatio)) || !playsHere(pm) ? play() : playHeld(pick, play);
    if (result && typeof result.then === 'function') {
        result.then(settled, settled); // a photo's play too, or one that failed
    }
    return result;
}

function startPick() {
    var pick = { at: Date.now(), asked: [], giveUp: new window.AbortController() };
    picks.push(pick);
    return pick;
}

// play(), what it asks this server for in its turn being held.
function playHeld(pick, play) {
    playMade = pick;
    try {
        return play();
    } finally {
        playMade = null;
        if (pick.asked.length) {
            holdPick(pick);
        }
    }
}

// Not another script's request, or a report of the fixes' own. filtered-play's, in its play's turn, is SERVER_THERE.
function asksForItems(input, init) {
    var path = typeof input === 'string' && fetchMethod(input, init) === 'GET' && serverPath(input);
    return !!path && (/^\/(users\/[^/]+\/)?(items|shows|playlists|artists|persons|livetv)\b/.test(path) || (!!playMade && path === '/' + SERVER_THERE.toLowerCase()));
}

// Whether a request for items is made at a press that plays them once they come: a row's (playAllFromHere, shortcuts.js v12.4
// 20-55; its menu's entry too), a list's Play or Shuffle (list.js 747-801, movies.js 34-51, musicalbums.js 16-29), or an
// instant mix (playbackmanager.js 4137-4156).
function pressAsks(input) {
    var e = window.event, on = e && e.type === 'click' && e.target.closest && e.target.closest('[data-action],.btnPlay,.btnPlayAll,.btnShuffle');
    return INSTANT_MIX.test(input) ||
        (on ? (on.getAttribute('data-action') || PLAY_FROM_HERE) === PLAY_FROM_HERE : takeMenuEntry(PLAY_FROM_HERE));
}

// At each fetch, before it is sent.
function noteAsking(input, init) {
    asking = null;
    if (!foundPm || !(playMade || menuEntry || window.event || INSTANT_MIX.test(input)) || !asksForItems(input, init)) {
        return undefined;
    }
    asking = playMade;
    if (!asking && pressAsks(input) && playsHere(foundPm)) {
        dropPicks();
        asking = startPick();
    }
    return asking ? copyOf(init, { signal: asking.giveUp.signal }) : undefined;
}

// The same, once it is: answered when all of its play's are.
function askedByPlay(pick, result, send) {
    var answer = new Promise(function (resolve, reject) {
        pick.asked.push({ result: result, send: send, resolve: resolve, reject: reject });
    });
    if (pick !== playMade) { // a press's: this one alone
        holdPick(pick);
    }
    return answer;
}

// What a play asked for is answered all at once. Asked for again, the first of it goes alone, then the others.
function holdPick(pick) {
    var asked = pick.asked, came = function (response) {
        if (pick.partCame && !serverIsAway(response.status)) {
            pick.partCame();
        }
        return response;
    };
    pick.answered = function () {
        pick.at = Date.now();
    };
    answerOnceBack(pick, answerOfAll(asked.map(function (a) { return a.result.then(came); })), function (signal) {
        return asked[0].send(signal).then(came).then(function (first) {
            if (serverIsAway(first.status)) {
                return { status: first.status, all: asked.map(function () { return first; }) }; // if it is passed on
            }
            pick.giveUp.abort(); // asked before this one, and unanswered: their connections died
            return answerOfAll([first].concat(asked.slice(1).map(function (a) { return a.send(signal).then(came); })));
        });
    }).then(function (answer) {
        asked.forEach(function (a, i) { a.resolve(answer.all[i]); });
    }, function (e) {
        picks = picks.filter(function (p) { return p !== pick; });
        asked.forEach(function (a) { a.reject(e); });
    });
}

// One answer for several: away when one of them is.
function answerOfAll(requests) {
    return Promise.all(requests).then(function (all) {
        var away = all.filter(function (response) { return serverIsAway(response.status); })[0];
        return { status: (away || all[0]).status, all: all };
    });
}

// Whether there was one to drop.
function dropPicks() {
    var held = picks.filter(function (pick) { return pick.drop; });
    held.forEach(function (pick) { pick.drop(); });
    return held.length > 0;
}

// Whether a stop is jellyfin-web's own, of its theme song (stopIfPlaying, themeMediaPlayer.js v12.4 54-60): it names no
// player, and is made as a page shows or once the page's requests are answered, whose loadend is still the window's event
// then (as next-stop's themePages). A Stop key, or another device's, names none either, but comes as an event; the one in
// the menu of the bar that shows what plays follows its click, and the Android app's notification asks for
// playbackManager right before (RemotePlayerService.kt v2.7.3 452).
function stopsTheme(player) {
    var event = window.event, users = takeMenuEntry('stopPlayback') || appAsks;
    if (users || !themeOwner || player || (event && event.type !== 'viewshow' && event.type !== 'loadend')) {
        return false;
    }
    themeOwner = false;
    return true;
}

// At each click: a menu's entry (actionSheet.ts v12.4 262), acted on once the menu has closed (itemContextMenu.js 564-615).
function menuClicked(e) {
    var entry = e.target.closest && e.target.closest('.actionSheetMenuItem');
    menuEntry = entry ? entry.getAttribute('data-id') : null;
    clearTimeout(menuClosing);
    menuClosing = entry ? setTimeout(function () { menuEntry = null; }, MENU_CLOSES) : null;
}

// Whether the last click was on that entry of a menu: said once.
function takeMenuEntry(id) {
    var taken = menuEntry === id;
    if (taken) {
        menuEntry = null;
    }
    return taken;
}

// The app calls NavigationHelper.playbackManager.<what>() from outside the page (WebappFunctionChannel.kt).
function hearApp(helper) {
    var pm = helper.playbackManager;
    Object.defineProperty(helper, 'playbackManager', {
        configurable: true, enumerable: true,
        get: function () {
            appAsks = true;
            Promise.resolve().then(function () { appAsks = false; });
            return pm;
        },
        set: function (value) { pm = value; }
    });
}

// Whether something picked is on its way to its player.
function pickComing() {
    return picks.some(function (pick) { return pick.drop || Date.now() - pick.at < PLAY_SETTLES; });
}

// ------------------------------------------------------------------ server-wait: the hooks

function hookNextItem(pm) {
    onPlayChosen(function (n, item) {
        itemChosen(pm, item);
    });
    chainMethod(pm, 'nextTrack', function (nextTrack) {
        return function (player) {
            return attempt('playbackManager.nextTrack', nextWhileHeld, [pm, player]) ? undefined : nextTrack.apply(this, arguments);
        };
    }, null, true);
    chainMethod(pm, 'stop', function (stop) {
        return function (player) {
            var self = this, args = arguments, run = function () { return stop.apply(self, args); };
            loadingMove = null;
            if (!stopsTheme(player) && dropPicks()) {
                hideSpinner();
            }
            return heldMove && (!player || player === currentPlayer(pm) || player === heldMove.player) ? stopWhileHeld(pm, run) : run();
        };
    }, null, true);
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            var self = this;
            return playPicked(pm, options, function () { return play.call(self, options); });
        };
    }, null, true);
    onPlaybackEvent(pm, 'playbackstart', function (e, player) {
        loadingMove = null;
        themeOwner = themeOwner && !!player && !!player.streamInfo && themeStream(player.streamInfo);
        pm.getPlayers().forEach(numberAskedPlays); // a player registered before the fixes, and not played in yet
    });
    ['playbackcancelled', 'playbackerror'].forEach(function (type) {
        onPlaybackEvent(pm, type, function () {
            loadingMove = null;
            if (heldMove) { // given up by jellyfin-web itself (a second server's API client has a limit of its own)
                dropMove();
                heldMove = null;
            }
        });
    });
    onPlaybackEvent(pm, 'playbackstop', function (e, info) {
        if (leftEmpty && info && info.player === leftEmpty) {
            setTimeout(function (player) {
                if (leftEmpty === player) { // nothing picked since
                    leftEmpty = null;
                    stopEmpty(pm, player);
                }
            }, 100, leftEmpty); // next-stop's part comes first
        }
    });
    onVideoPageClosing(function () {
        var move = heldMove;
        if (move && move.item.MediaType === 'Video') {
            move.over = true;
            if (move.waits) {
                Promise.resolve().then(function () { // once the page has let go of the player: it goes back at its stop (559)
                    pm.stop(move.player);
                });
            }
        }
    });
}

FIXES['server-wait'] = function () {
    followPlaces(); // for letPlaceGo
    withPlaybackManager(hookNextItem);
    onFetchSend(noteAsking);
    onFetchResult(function (input, init, result, send) {
        return asking ? askedByPlay(asking, result, send) : holdNextItem(input, init, result, send);
    });
    if (androidApp()) {
        whenSet('NavigationHelper', hearApp);
    }
    whenSet('Hls', function (Hls) { // jellyfin-web's, set the first time a page needs it (htmlVideoPlayer/plugin.js 127)
        var defaults = Hls.DefaultConfig;
        if (!defaults || typeof defaults.loader !== 'function') {
            return;
        }
        ['fLoader', 'pLoader'].forEach(function (name) { // its segments', its playlists'
            defaults[name] = defaults[name] || waitingLoader(defaults.loader);
        });
    });
    onTrigger('error', function (player, args, dispatch) {
        if (player && player.streamInfo) {
            player.streamInfo.__wcfErrorHeard = true; // for reportRefusal
        }
        return dispatch();
    });
    // media events don't bubble; these run before the element's own listeners
    document.addEventListener('error', onMediaError, true);
    document.addEventListener('waiting', onStandstill, true);
    document.addEventListener('click', menuClicked, true);
};
