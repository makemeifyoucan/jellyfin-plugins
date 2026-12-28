/*
 * The fix server-wait, in parts:
 *   server-wait: what it fixes, its state, and what all the waits share
 *   a video through hls.js: its segments, its playlists, and what the server refuses for good
 *   a file played as it is
 *   a stream gone silent: its connection died without a word
 *   the next item: the queue's, while the server is away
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
// 3. What the server refuses once it is there, playbackManager is told of (reportRefusal), so that its own retry plays on
//    from that place. A channel whose stream the server no longer has is opened anew by that retry.
// 4. The next item's requests are held back from jellyfin-web until the server answers them, for five minutes at most
//    ("the next item", below).
// 5. A stream that stands still with nothing more coming for 15 s is asked for again as one with an error is, and hls.js
//    is told that such a segment has timed out ("a stream gone silent", below).
// 6. A Play the server didn't answer is made again once it does, within five minutes ("Play pressed", below).
// A note says so (jellyfin-web's toast) once playback stands still for it.
// Every failure but the server's being away (serverIsAway) is Jellyfin's to handle, and so is an element's once the
// server is back where the stream can't be taken up at a place: a file converted as it is sent, or HLS played by the
// browser itself.
// Left alone: other addresses, and a stream still loading.
// Not checked after an upgrade: a wait never shows whether Jellyfin would have gone on. Retired by a plugin release
// (FixedIn).
var ASK_EVERY = 2000;
var NO_ANSWER_AFTER = 10000; // a request on a connection that died can hang for minutes; hls.js's own limit, too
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

// Playback stands still for the server, said at each try: noted at the first, by jellyfin-web's toast (Dashboard.alert
// with a text, dashboard.js v12.4 174-179).
function standsStill() {
    var now = Date.now(), another = now - stoodStillAt > ANOTHER_BREAK;
    stoodStillAt = now;
    if (another && window.Dashboard && typeof window.Dashboard.alert === 'function') {
        window.Dashboard.alert('Connection lost. Playback goes on by itself when it is back.');
    }
}

// ------------------------------------------------------------------ server-wait: a video through hls.js

// Rule 1. config: the hls.js's the loader is for. shouldRetry hears of each failed try that hasn't timed out, and alone
// decides (hls.js 1.6.16, src/utils/xhr-loader.ts). A refusal is asked for once more: a server that stops, its
// conversions first, answers 500 for the segment being made (seen live on 12.4, ffmpeg stopped with it as systemd does)
// or 404 (DynamicHlsController.cs v12.4 1980-1994).
function waitForServer(config) {
    var told = false, refused = 0;
    return {
        maxNumRetry: Infinity, retryDelayMs: ASK_EVERY, maxRetryDelayMs: ASK_EVERY,
        shouldRetry: function (policy, tries, timedOut, response) {
            var player = playerOf(config), hls = player && player._hlsPlayer;
            if (!hls || !serverPath(response.url)) {
                return false;
            }
            if (!serverIsAway(response.code)) {
                refused++;
                if (refused < 2) {
                    return true;
                }
                reportRefusal(player, hls, response.code);
                return false;
            }
            refused = 0;
            if (!told) {
                told = true;
                applied('server-wait', 'waited for the server to answer (' + response.code + ') with more of a video');
            } else if (runDry(player)) {
                standsStill();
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
            if (args[0].type !== 'manifest') {
                // the segment and playlist loaders' own copy, its retries taken out
                args[1].loadPolicy.errorRetry = waitForServer(config);
                timeOutSilence(self, config);
            }
        }, 'a video\'s segment');
        return loader;
    };
}

// Rule 5. hls.js's own limits are for a segment's first byte (10 s) and for all of it (120 s): one that has begun to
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
function reportRefusal(player, hls, code) {
    var stream = player.streamInfo, el = loadElement(player), place = el ? el.currentTime : 0, paused = !!el && el.paused;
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
        } else if (!player.currentTime()) {
            // The emptied player says 0, where the retry would start and a stop would be reported (getCurrentTicks, 2272).
            stream.transcodingOffsetTicks = Math.floor(place * 10000000);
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
// already (by its address, 3505-3523). Once a minute: a channel that fails as often is Jellyfin's to give up.
function openAnew(player, stream) {
    var now = Date.now();
    if (now - (player.__wcfOpenedAnew || 0) > 60000) {
        player.__wcfOpenedAnew = now;
        stream.liveStreamId = null;
        stream.url = stream.url.replace(/&(TranscodeReasons|Allow(Video|Audio)StreamCopy)=[^&]*/gi, '');
    }
}

// ------------------------------------------------------------------ server-wait: a file played as it is

// Rule 2. The stream keeps its wait until it has loaded again: a load that fails, the server gone once more, goes back to
// waiting. The browser says 4 for it (MEDIA_ERR_SRC_NOT_SUPPORTED), having nothing of the stream yet. Chromium pauses the
// element too, and it stays paused, at its place: nothing tells that pause from the user's.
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
    var silent = !!(wait && wait.silent); // its connection given up at last: the server was away
    if (!wait || silent) {
        wait = newWait(player, el);
    }
    wait.error = el.error;
    wait.wasAway = silent;
    askForStream(wait);
}

// What waits for the server, on its stream; one before it is over. Until its stream has loaded again, it has no places to
// go to, and is known by the wait before.
function newWait(player, el) {
    var stream = player.streamInfo, before = stream.__wcfWait;
    return (stream.__wcfWait = { el: el, player: player, stream: stream, placed: before ? before.placed : hasPlace(el), error: null });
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

// Whether what waits still does: nor loaded, nor (rule 5) going on by itself.
function stillWaits(wait) {
    return wait.stream.__wcfWait === wait && stillPlays(wait.player, wait.stream) && wait.el.error === wait.error &&
        (!wait.silent || isSilent(wait.silent));
}

function askForStream(wait) {
    if (!stillWaits(wait)) {
        if (wait.stream.__wcfWait === wait) {
            wait.stream.__wcfWait = null;
        }
        return;
    }
    askServer(wait.el.src, {
        method: 'HEAD',
        credentials: wait.el.crossOrigin === 'use-credentials' ? 'include' : 'same-origin' // as the element's requests
    }).then(function (status) {
        if (stillWaits(wait)) {
            streamAnswered(wait, status);
        }
    });
}

function streamAnswered(wait, status) {
    if (serverIsAway(status)) {
        if (wait.wasAway) {
            standsStill();
        }
        wait.wasAway = true;
        setTimeout(askForStream, ASK_EVERY, wait);
    } else if (wait.wasAway && status < 400 && wait.placed) {
        loadAgain(wait);
    } else if (wait.wasAway && wait.el.paused && (!wait.error || wait.error.code === 2)) {
        // Jellyfin's retry plays: asked for again once the user does (no 'play' comes from an element with a 4)
        wait.el.addEventListener('play', function () {
            askForStream(wait);
        }, { once: true });
    } else {
        wait.stream.__wcfWait = null;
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
    var el = wait.el, place = el.currentTime, speed = el.playbackRate, plays = !el.paused;
    el.autoplay = plays;
    el.src = el.src.split('#')[0]; // loads it; without the place it was opened at (#t=)
    el.currentTime = place; // before anything has loaded, where it will start
    el.playbackRate = speed;
    el.addEventListener('loadedmetadata', function () {
        wait.stream.__wcfWait = null;
        keepAudioTrack(wait);
    }, { once: true });
    if (wait.silent) { // looked at afresh, should this load go silent too
        wait.silent.since = Date.now();
        wait.silent = null;
    }
    if (plays) {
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

// Rule 5, for a file played as it is. From the element's 'waiting' on, it is looked at until it goes on: standing still
// at one place, dry, with nothing coming (no 'progress', which browsers fire as data comes) for SILENT_FOR, its stream is
// asked for as after an error (rule 2), and loaded again once the server answers. (Media3's StuckPlayerDetector goes by
// the same: neither the place nor the buffer changed.) A slow stream is left alone, however slow.
// Loading again throws away a request the server may only be slow to answer (a disk spinning up, a file from a cloud):
// each time it has, without the stream going on since, the next is given twice as long.
// It is looked at on a hidden page too (a phone's screen is locked while it plays), where timers may run once a minute:
// the time is the clock's, and two looks at least, as a phone that slept has had nothing in that time.
var SILENT_FOR = 15000, LOOK_EVERY = 5000;
var standstill = null; // the stream looked at: { player, el, stream, at: its place, since: when it last moved or was fed, looks: since then, fed }

function onStandstill(e) {
    var player = startedPlayer(), el = e.target;
    if (!player || el !== loadElement(player) || !serverPath(el.src) || /\.m3u8/i.test(el.src) || foundPm.syncPlayEnabled ||
        (standstill && standstill.stream === player.streamInfo)) {
        return;
    }
    var w = standstill = { player: player, el: el, stream: player.streamInfo, at: el.currentTime, since: Date.now(), looks: 0, fed: false };
    var feed = function () { w.fed = true; };
    var look = function () {
        if (standstill === w && lookAt(w)) {
            setTimeout(look, LOOK_EVERY);
            return;
        }
        el.removeEventListener('progress', feed);
        if (standstill === w) {
            standstill = null;
        }
    };
    el.addEventListener('progress', feed);
    setTimeout(look, LOOK_EVERY);
}

// Whether nothing has come or moved since the last look that something had.
function isSilent(w) {
    return !w.fed && w.el.currentTime === w.at && runDry(w.player);
}

// A look at w: whether to go on looking. Paused, it is looked at again from the 'waiting' of the user's Play.
function lookAt(w) {
    var moved = w.el.currentTime !== w.at, wait = w.stream.__wcfWait;
    if (!stillPlays(w.player, w.stream) || w.el.paused || w.el.error) {
        return false;
    }
    if (!isSilent(w)) {
        if (moved && (w.fed || !runDry(w.player))) { // it goes on
            w.stream.__wcfSilences = 0;
            return false;
        }
        w.at = w.el.currentTime;
        w.since = Date.now();
        w.looks = 0;
        w.fed = false;
        return true;
    }
    w.looks++;
    if (wait && wait.silent === w) {
        return true; // asked for already
    }
    var silences = w.stream.__wcfSilences || 0;
    if (w.looks > 1 && Date.now() - w.since >= SILENT_FOR * Math.pow(2, silences)) {
        w.stream.__wcfSilences = silences + 1;
        wait = newWait(w.player, w.el);
        wait.silent = w;
        wait.wasAway = true;
        askForStream(wait);
    }
    return true;
}

// ------------------------------------------------------------------ server-wait: the next item

// nextTrack (at an item's end too), previousTrack and setCurrentPlaylistItem ask the server for the item as they
// stop what plays (getItem, playbackmanager.js v12.4 2681): the first request of theirs whose failure ends the play
// (onPlaybackRejection). A song's play then asks for its album (3036) and for its stream's kind (HEAD,
// htmlAudioPlayer/plugin.js v12.4 74-86), whose failures end it too. Each is held: while the server is away
// jellyfin-web hears nothing of it, and it is asked for again, every two seconds and at once when the browser is back
// online, until the server answers it (with a refusal, too: Jellyfin's to handle). It is known where playbackManager chooses the item's player, in the turn it asks in
// (onPlayChosen): a play of one of the queue's entries.
// 1. Whatever is played while a request is held (another move, the same one again, a pick) takes its place, from there
//    on: the held one is never answered. The player holds nothing by then, which Jellyfin can't leave for something
//    else (onPlaybackChanging throws, 3617), so it isn't the current one for that turn (letPlayPass). What doesn't get
//    there leaves the wait alone: a photo or a book (playOther, 2343), a pick the server didn't answer for. Once
//    it waits, an answer that comes while a pick is on its way (its intros, a bitrate test) is left, for PLAY_SETTLES at
//    most: its item would load under the pick, and that throw then lose it.
//    A web trailer, no item of the server's, isn't asked about there (getPlayer, 3059-3065): it ends the wait at once.
// 2. Next once it waits, for the same entry, only asks at once: next-twice would keep it for the entry after.
// 3. A theme song leaves what is held alone, as it does what plays (themeMediaPlayer.js v12.4 22-26).
// 4. A Stop ends the wait, and so does leaving the video page during an episode's: Jellyfin's own stop there fails, the
//    player holding nothing (video/index.js v12.4 1591, on to playbackmanager.js 1004). Before the request has failed
//    they are only noted: it may be answered yet, and is Jellyfin's then. The player, left with nothing, is let go as a
//    Stop does it (stopEmpty), or nothing could be played after it.
// 5. After five minutes, by the clock (a phone may have slept through them), Jellyfin has a refusal, and gives its
//    message.
// 6. An entry taken out of the queue meanwhile gives way to the next one. Any other change of the queue leaves what
//    waits alone, as it does what loads: it plays, and the queue goes on from its new place.
// Left to Jellyfin:
// - a server that goes away between an episode's or a film's request and the ones that follow (PlaybackInfo, by
//   XMLHttpRequest, and the stream), or between a song's last one and its stream: under a second;
// - a move from another plugin's player, or in a SyncPlay group; theme media's own;
// - a pick lost to the queue's item, as without this fix: that item's first request was only slow, or the pick took
//   longer than PLAY_SETTLES;
// - with next-stop off, a Stop so soon after a Next that no player is chosen yet: its message comes.
var NEXT_WAITS_FOR = 300000;
// The last move, until its request is answered: { item, player, at, drop: lets go of its request, once it is asked for
// (in this turn), waits: its request has failed, ask: asks again, picks: when each pick on
// its way was made, over: a Stop came }
var heldMove = null;
var loadingMove = null; // the last move, its last request answered: until its item starts, a song's next one is held as well
var leftEmpty = null; // a player whose stop is under way, to be let go after it (stopEmpty)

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
    if (pm.syncPlayEnabled || !queuedPlayer(player) || themeStream({ item: item }) || queue.getPlaylist().indexOf(item) < 0) {
        return;
    }
    var move = heldMove = { item: item, player: player, at: Date.now(), picks: [] };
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
function asksForSong(method, url, song) {
    var stream = /\/Audio\/([^/?]+)\//i.exec(url);
    return method === 'HEAD' ? !!stream && idOf(stream[1]) === idOf(song.Id) :
        method === 'GET' && !!song.AlbumId && asksForItem(url, { Id: song.AlbumId });
}

// At each fetch (onFetchResult): the move's request, answered once the server has answered it.
function holdNextItem(input, init, result, send) {
    var move = heldMove || loadingMove;
    if (!move || move.drop || typeof input !== 'string') {
        return undefined;
    }
    var method = fetchMethod(input, init);
    if (heldMove ? method !== 'GET' || !asksForItem(input, move.item) : !asksForSong(method, input, move.item)) {
        return undefined;
    }
    heldMove = move;
    loadingMove = null;
    move.waits = false;
    return new Promise(function (resolve) {
        waitForItem(move, result, send, resolve);
    });
}

// A request can hang for minutes on a connection that died (a phone's signal gone): after ten seconds it counts as
// refused, but its answer still counts if it comes (a slow server's).
function waitForItem(move, first, send, resolve) {
    var last = first, tries = 1, quiet = false, timer = null, silence = null;
    // The request answered, for jellyfin-web, or over.
    var end = function (answer) {
        [timer, silence].forEach(clearTimeout);
        window.removeEventListener('online', ask);
        last = move.ask = move.drop = null;
        if (answer) {
            heldMove = null;
            loadingMove = move;
            resolve(answer);
        }
    };
    var ask = function () {
        tries++;
        listen(last = send());
    };
    var refused = function (silent) {
        if (move.waits || silent) {
            standsStill();
            if (move.item.MediaType === 'Audio' && !quiet) {
                quiet = true; // once: another page's own spinner stays
                hideSpinner(); // the pages are the user's meanwhile
            }
        }
        if (!move.waits) {
            move.waits = true;
            move.ask = ask;
            window.addEventListener('online', ask);
        }
        clearTimeout(timer);
        timer = setTimeout(ask, ASK_EVERY);
    };
    var heard = function (asked, status) {
        var away = serverIsAway(status);
        if (!last || (away && asked !== last)) {
            return; // over, or asked again since
        }
        clearTimeout(silence);
        if (away && move.over) {
            endMoveWait(foundPm);
        } else if (!away && move.waits && ((pickWait && pickWait.waits) || move.picks.some(function (at) { return Date.now() - at < PLAY_SETTLES; }))) {
            move.at += ASK_EVERY; // not the server's time
            clearTimeout(timer);
            timer = setTimeout(ask, ASK_EVERY);
        } else if ((away || move.waits) && Date.now() - move.at > NEXT_WAITS_FOR) {
            end(Promise.reject(new TypeError('no answer from the server')));
        } else if (away) {
            refused(status === null);
        } else if (!move.waits) {
            end(asked);
        } else if (!attempt('the queue', queueMovedOn, [foundPm, move])) {
            applied('server-wait', 'waited for the server to answer with the next item, asked ' + tries + ' times');
            end(asked);
        }
    };
    var listen = function (asked) {
        clearTimeout(timer);
        clearTimeout(silence);
        silence = setTimeout(heard, NO_ANSWER_AFTER, asked, null);
        answerStatus(asked).then(function (status) {
            heard(asked, status);
        });
    };
    move.drop = end;
    listen(first);
}

// Rule 6, once the server is back: whether the queue goes on to another entry.
function queueMovedOn(pm, move) {
    var queue = pm._playQueueManager, paused = pauseWanted;
    if (queue.getPlaylist().indexOf(move.item) >= 0) {
        return false;
    }
    if (queue.getNextItemInfo()) {
        dropMove();
        pm.nextTrack(move.player);
        pauseWanted = paused; // no press of the user's (early-pause)
    } else {
        endMoveWait(pm);
    }
    return true;
}

// ------------------------------------------------------------------ server-wait: the next item, presses meanwhile

// Rule 2: whether a Next goes no further.
function nextWhileHeld(pm, player) {
    if (!heldMove || !heldMove.ask || queueItemAsked(pm, 'nextTrack', player) !== heldMove.item) {
        return false;
    }
    if (on['early-pause']) {
        earlyPauseAsk(pm, 'nextTrack'); // a Pause before it is over, as at any Next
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

// Rules 1 and 3.
function playWhileHeld(pm, options, play) {
    // A page opened as the server came back. Answered as played, the page's end would stop the queue (54-60).
    if (themePlay(options)) {
        return Promise.reject(new Error('the queue waits for the server'));
    }
    var picked = options && options.items && options.items[options.startIndex || 0];
    var picks = heldMove.picks, at = Date.now();
    picks.push(at);
    if (picked && !picked.Id) { // a web trailer
        attempt('playbackManager.play', endMoveWait, [pm]);
    }
    return afterSettling(play, function () { // a photo's play too, or a pick's that failed
        picks.splice(picks.indexOf(at), 1);
    });
}

// ------------------------------------------------------------------ server-wait: Play pressed while the server is away

// Rule 6. playbackManager.play asks the server for the items (an album's, an artist's, an episode's season) before it
// stops or changes anything (playbackmanager.js v12.4 2115-2160). When that finds the server away, play() is refused:
// the note is said, the spinner hidden, the server asked every two seconds, and the same play made again once it answers,
// for NEXT_WAITS_FOR at most. What plays meanwhile plays on.
// 1. A newer play ends the wait (not a theme song's), and so does a Stop.
// 2. The queue's next item, held at the same time, waits for this one (waitForItem): something picked comes first.
// 3. The options are copied before the play, which changes its own (startIndex).
// 4. A request that hangs is refused after 30 s, with no error (fetchWithTimeout, jellyfin-apiclient 1.11.0
//    src/apiClient.js). A play with nothing in it is too, but at once, and with Jellyfin's message (2337-2341).
// Left to Jellyfin: theme media, another plugin's plays (their mark in aspectRatio: "a number for each play"), another
// device's player, a SyncPlay group, and a play whose items the page has (a film's or a song's own page), which is refused
// past that point, with Jellyfin's message.
var REQUEST_LIMIT = 29000; // rule 4's, a second less for the timers
var pickWait = null; // the last play: { at, waits: refused, for the server }

function playOnceBack(pm, options, play) {
    if (!options || (options.aspectRatio && !numberIn(options.aspectRatio)) || !playsHere(pm)) {
        return play(options);
    }
    var asked = copyOf(options), pick = pickWait = { at: Date.now(), waits: false }, made = pick.at;
    var refused = function (e) {
        // a request that failed (fetch's own error), its answer (jellyfin-apiclient rejects with the response), or neither
        var away = e ? e instanceof TypeError || e.status > 501 : Date.now() - made > REQUEST_LIMIT;
        if (pickWait !== pick || !away) {
            throw e;
        }
        hideSpinner();
        stoodStillAt = 0; // a press is answered with the note, however soon after the last one
        pick.waits = true;
        return backAgain(pick).then(function (wasAway) {
            var again = pickWait === pick && wasAway !== null;
            pick.waits = false;
            if (!again) {
                throw e;
            }
            made = Date.now();
            return Promise.resolve(play(copyOf(asked))).then(null, wasAway ? refused : function (x) {
                hideSpinner(); // there all along: another failure
                throw x;
            });
        });
    };
    var result = play(options);
    return result && typeof result.then === 'function' ? result.then(null, refused) : result;
}

// Once the server answers: whether it was away until then; null when pick no longer waits for it.
function backAgain(pick) {
    var wasAway = false;
    return new Promise(function (resolve) {
        (function ask() {
            if (pickWait !== pick || Date.now() - pick.at > NEXT_WAITS_FOR) {
                resolve(null);
                return;
            }
            askServer(serverAddress() + '/System/Ping', {}).then(function (status) {
                if (!serverIsAway(status)) {
                    if (wasAway) {
                        applied('server-wait', 'waited for the server to answer, then played what was picked');
                    }
                    resolve(wasAway);
                    return;
                }
                wasAway = true;
                if (pickWait === pick) {
                    standsStill();
                }
                setTimeout(ask, ASK_EVERY);
            });
        })();
    });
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
            loadingMove = pickWait = null;
            return heldMove && (!player || player === currentPlayer(pm) || player === heldMove.player) ? stopWhileHeld(pm, run) : run();
        };
    }, null, true);
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            var self = this;
            return playOnceBack(pm, options, function (o) {
                var run = function () { return play.call(self, o); };
                return heldMove ? playWhileHeld(pm, o, run) : run();
            });
        };
    }, null, true);
    onPlaybackEvent(pm, 'playbackstart', function () {
        loadingMove = null;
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
    withPlaybackManager(hookNextItem);
    onFetchResult(holdNextItem);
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
};
