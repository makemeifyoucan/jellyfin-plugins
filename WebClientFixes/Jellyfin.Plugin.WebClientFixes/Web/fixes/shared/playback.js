/*
 * What several fixes share about playback:
 *   shared: playback: playbackManager, its players, media elements
 *   playback: playbackManager and its events
 *   playback: Jellyfin's players and media elements
 *   playback: a stream the server opened, a channel's
 *   playback: what a player holds, and what was asked for
 *   playback: hooks into plays and events
 */
// ================================================================== shared: playback: playbackManager, its players, media elements
// ------------------------------------------------------------------ playback: playbackManager and its events

// jellyfin-web's playbackManager (foundPm, once found). The Android app hands it out as
// NavigationHelper.playbackManager. Browsers don't expose it, but jellyfin-web's own components subscribe to its
// events through window.Events (library pages, the header) before anyone can press play: the first object
// subscribed to that looks like it is the one. Events.on is wrapped only until it is found.
var foundPm = null;

function isPlaybackManager(o) {
    return !!o && typeof o.play === 'function' && typeof o.getCurrentPlayer === 'function' && typeof o.getPlayerState === 'function';
}

var withPlaybackManager = waitFor('playbackManager', 'playbackManager', function (found) {
    var take = function (pm) {
        if (!foundPm && isPlaybackManager(pm)) {
            foundPm = pm;
            found(pm);
        }
    };
    // The app's NavigationPlugin sets window.NavigationHelper, then its playbackManager: looked at right after.
    if (androidApp()) {
        whenSet('NavigationHelper', function () {
            setTimeout(function () { take(window.NavigationHelper && window.NavigationHelper.playbackManager); }, 0);
        });
    }
    whenSet('Events', function (ev) {
        if (foundPm || typeof ev.on !== 'function') {
            return;
        }
        var on = ev.on;
        var watched = function (obj) {
            if (foundPm || isPlaybackManager(obj)) {
                if (ev.on === watched) {
                    ev.on = on; // found: no more looking
                }
                take(obj);
            }
            return on.apply(this, arguments);
        };
        ev.on = keepMarks(watched, on);
    });
});

// Subscribes to one of jellyfin-web's events (of playbackManager, a player, the API client, the document), through
// window.Events once jellyfin-web has set it. fn failing is listed and stops nothing: jellyfin-web's trigger runs the
// listeners without a try (src/utils/events.ts), so a throw would skip Jellyfin's listeners after it and reach the
// code that fired the event.
function onPlaybackEvent(pm, type, fn) {
    whenSet('Events', function (ev) {
        if (typeof ev.on === 'function') {
            ev.on(pm, type, function () {
                try {
                    return fn.apply(this, arguments);
                } catch (e) {
                    hookFailed('a listener of ' + type, e); // not onTrigger's 'the event …': the others ran
                    return undefined;
                }
            });
        }
    });
}

// fn(player) as playbackManager announces each player starting an item (playbackstart), for the fixes that step into
// a player as it first plays: one listener for them all. A fix failing there leaves the item playing all the same.
var playerStartFns = null;

function onPlayerStart(fn) {
    if (!playerStartFns) {
        playerStartFns = [];
        withPlaybackManager(function (pm) {
            onPlaybackEvent(pm, 'playbackstart', function (e, player) {
                callEach(playerStartFns, [player], 'a player starting');
            });
        });
    }
    playerStartFns.push(fn);
}

// fn(player) for each plugin pluginManager registers (any kind: fn picks the players it wants), once Jellyfin's own
// listeners have had it (playbackManager's makes a player local), and for a player registered before the fixes
// were, at its items' starts (onPlayerStart). fn may see a player again: it wraps it once.
function onEachPlayer(fn) {
    onTrigger('registered', function (obj, args, dispatch) {
        var result = dispatch();
        fn(args && args[0]); // failing, the player as Jellyfin has it (listed by onTrigger)
        return result;
    });
    onPlayerStart(fn);
}

// call()'s answer, done() running once it has settled: at once when call() throws or answers anything but a promise,
// else as the promise settles, either way. For wrappers of playbackManager's play and stop.
function afterSettling(call, done) {
    var result;
    try {
        result = call();
    } catch (e) {
        done();
        throw e;
    }
    if (result && typeof result.then === 'function') {
        result.then(done, done);
    } else {
        done();
    }
    return result;
}

// ------------------------------------------------------------------ playback: Jellyfin's players and media elements

// Jellyfin's own local players, the only ones the fixes act on: jellyfin-web's (its audio and video players, and those
// for photos, books, PDFs, comics and YouTube), Jellyfin Desktop's (mpv), the Android app's (ExoPlayer, an external
// app), the iOS app's (its native audio and video players, jellyfin-expo's NativeAudioPlayer and NativeVideoPlayer)
// and the Xbox app's (its native video player, Windows' MediaPlayer or VLC, jellyfin-xbox's winuwp.js). Another
// plugin's player (one for books, say) fixes Jellyfin's bugs for itself, and is left alone: the plugins split by
// player, neither looking for the other.
var JELLYFIN_PLAYERS = ['htmlaudioplayer', 'htmlvideoplayer', 'photoplayer', 'bookplayer', 'pdfplayer', 'comicsplayer',
    'youtubeplayer', 'mpvaudioplayer', 'mpvvideoplayer', 'exoplayer', 'externalplayer', 'expoaudioplayer',
    'expovideoplayer', 'uwpmediaplayervideoplayer', 'uwpvlcvideoplayer'];

function jellyfinPlayer(player) {
    return !!player && !!player.isLocalPlayer && JELLYFIN_PLAYERS.indexOf(player.id) >= 0;
}

// One of Jellyfin's own players whose queue playbackManager runs (enableLocalPlaylistManagement: no getPlaylist).
function queuedPlayer(player) {
    return jellyfinPlayer(player) && typeof player.getPlaylist !== 'function';
}

// jellyfin-web's own audio and video players.
function webPlayer(player) {
    return !!player && (player.id === 'htmlaudioplayer' || player.id === 'htmlvideoplayer');
}

function currentPlayer(pm) {
    try {
        return pm.getCurrentPlayer() || null;
    } catch (e) {
        return null;
    }
}

// Whether a play goes to a player of this page: no SyncPlay group, nor another device's player, in charge.
function playsHere(pm) {
    var player = currentPlayer(pm);
    return !pm.syncPlayEnabled && (!player || !!player.isLocalPlayer);
}

// Another plugin's local player.
function otherLocalPlayer(player) {
    return !!player && player.isLocalPlayer === true && !jellyfinPlayer(player);
}

// jellyfin-web's loading spinner (loading.ts sets window.Loading).
function hideSpinner() {
    try {
        window.Loading.hide();
    } catch (e) { /* none shown */ }
}

// Whether a media element has media loaded: its src attribute, or a source it picked itself (from <source> children)
// and still holds. currentSrc alone doesn't say: jellyfin-web empties an element by setting src to '' and removing the
// attribute (htmlMediaHelper's resetSrc, at every stop), and Chromium keeps the old address in currentSrc (an empty src
// fails before a new one is chosen), with nothing loaded (networkState empty or no source).
function hasSource(el) {
    if (el.getAttribute('src')) {
        return true;
    }
    return !!el.currentSrc && (el.networkState === 1 || el.networkState === 2); // NETWORK_IDLE, NETWORK_LOADING
}

// Whether it plays: media loaded, neither paused nor ended.
function elementPlays(el) {
    return hasSource(el) && !el.paused && !el.ended;
}

// Whether an audio or video element on the page passes test (hasSource, elementPlays).
function anyMedia(test) {
    return Array.prototype.some.call(document.querySelectorAll('audio, video'), test);
}

// Whether el is one of Jellyfin's own media elements: jellyfin-web's audio player's <audio class="mediaPlayerAudio">
// (htmlAudioPlayer createMediaElement) or its video player's <video class="htmlvideoplayer">. Another plugin's
// player plays in an element of its own, which the fixes leave alone.
function jellyfinMedia(el) {
    return !!el && typeof el.matches === 'function' && el.matches('audio.mediaPlayerAudio, video.htmlvideoplayer');
}

// Where playbackManager reads the player to be, in which item, and whether paused.
function readPosition(pm, player) {
    try {
        var st = pm.getPlayerState(player);
        return { ticks: st.PlayState.PositionTicks || 0, item: (st.NowPlayingItem && st.NowPlayingItem.Id) || null, paused: !!st.PlayState.IsPaused };
    } catch (e) {
        return null;
    }
}

// A play that reloads the item playing: playbackManager's changeStream (a quality, audio or burned-in subtitle change,
// a seek the stream can't make, the retry after an error) hands the same item's new stream to player.play through
// setSrcIntoPlayer, the one play whose streamInfo has resetSubtitleOffset false.
function isReload(streamInfo) {
    return !!streamInfo && streamInfo.resetSubtitleOffset === false;
}

// ------------------------------------------------------------------ playback: a stream the server opened, a channel's

// Whether a stream is one the server opened for this play before the player's play (a Live TV channel:
// playbackmanager.js v12.4 lines 3023-3027). The server closes it only at a stop report naming it, its transcode's end
// or the session's (SessionManager.cs v12.4 lines 317 and 1153, TranscodeManager.cs 245): a play refused or withheld
// reports nothing, and would leave it open, its tuner held (seen live on 12.4). closeLive closes it.
function liveStream(streamInfo) {
    return !!(streamInfo && streamInfo.liveStreamId); // createStreamInfo: its media source's LiveStreamId (line 2858)
}

// The stream the server opened for streamInfo ({ id, closed: whether something has closed it, started: whether a stream
// of it has }): one for a play's stream, a copy that holds its place (holdPlace), and those the player is given as it is
// loaded again (noteStreams).
function opening(streamInfo) {
    streamInfo.__wcfLive = streamInfo.__wcfLive || { id: streamInfo.liveStreamId, closed: false, started: false };
    return streamInfo.__wcfLive;
}

// Closes the stream the server opened for a play a fix has refused, withheld or ended, as Jellyfin MPV Shim
// (media.py, _close_stream) and Jellyfin for Kodi (player.py) do with theirs, and ends its transcode, if one began: that
// request leaves the stream open (TranscodeManager.cs v12.4 194-247). Not a stop report: one moves the session, and
// doesn't close a stream of an id another session has started when this one hasn't (SessionManager.cs 325-360, 797).
// Once for each stream opened, and not by its id: the server counts a stream's viewers (MediaSourceManager.cs
// 1007), and two of one M3U channel have the same id, so a second close would end the other's. And never one Jellyfin's
// own stop report names (reported). One that fails isn't tried again: whether the server had closed it, its answer lost,
// can't be told. The page may be closing, or close before an answer comes: neither request waits for the other, and both
// outlive it (fetch's keepalive). jellyfin-apiclient's don't: seen live on 12.4, a close that never reached the server,
// and an M3U tuner left open. Chromium before 84 refuses a request with keepalive to another origin whose leave
// it must ask first (fetch_manager.cc, 72 to 83), as these two are; its error doesn't say so. There they go without.
function closeLive(streamInfo) {
    if (!liveStream(streamInfo) || opening(streamInfo).closed) {
        return;
    }
    opening(streamInfo).closed = true;
    Promise.resolve().then(function () {
        var api = window.ApiClient, session = streamInfo.playSessionId, headers = {}, chromium = /Chrome\/(\d+)/.exec(navigator.userAgent);
        var send = function (method, path, query) {
            var url = api.getUrl(path, query), outlives = !chromium || chromium[1] >= 84 || new URL(url, location.href).origin === location.origin;
            window.fetch(url, { method: method, headers: headers, keepalive: outlives }).catch(noop);
        };
        api.setRequestHeaders(headers);
        if (session) {
            send('DELETE', 'Videos/ActiveEncodings', { deviceId: api.deviceId(), PlaySessionId: session });
        }
        send('POST', 'LiveStreams/Close', { liveStreamId: streamInfo.liveStreamId });
    }).catch(noop);
}

var closedLoading = false; // whether a channel was closed as the page went (closeLoading)

// As the page goes: a channel still loading. jellyfin-web reports a stop then only for the current player, and only
// where it plays (its onAppClose, 3809-3817): not for a channel picked over nothing, or over a song. One it has
// reported started is its own to report. One the server is still opening has no player yet, and can't be told from here.
function closeLoading(e) {
    if (sentByView(e) || !foundPm || !closesLive()) {
        return;
    }
    foundPm.getPlayers().forEach(function (player) {
        var stream = player && player.streamInfo;
        if (jellyfinPlayer(player) && liveStream(stream) && !liveStarted(stream)) {
            closeLive(stream);
            closedLoading = true;
        }
    });
}

// The page come back to, as the browser had kept it, that channel loading on with no stream: loaded anew, as where the
// browser keeps none. Not while something else plays there, which that would end.
function reopenPage(e) {
    if (!e.persisted || !closedLoading) {
        return;
    }
    closedLoading = false;
    var player = currentPlayer(foundPm), stream = player && player.streamInfo;
    if (!(stream && stream.started)) {
        location.reload();
    }
}

function closesLive() {
    return repairing('skipped-load') || repairing('next-stop');
}

// Whether playbackManager has reported a channel's stream as started, which maps this session to it on the server.
function liveStarted(stream) {
    return !!stream.started || opening(stream).started;
}

// playbackManager's reads of a player's state (getPlayerState), for its reports: each fn(state, player, named, current)
// may change what was read. named: the read names its item (the start report's). current: the current player.
var playerStateFns = null;

function onPlayerState(fn) {
    if (!playerStateFns) {
        playerStateFns = [];
        withPlaybackManager(function (pm) {
            afterMethod(pm, 'getPlayerState', null, function (self, args, state) {
                var current = currentPlayer(pm), player = args[0] || current;
                for (var i = 0; i < playerStateFns.length; i++) {
                    playerStateFns[i](state, player, !!args[1], current);
                }
            }, 'playbackManager.getPlayerState');
        });
    }
    playerStateFns.push(fn);
}

// A report of Jellyfin's names a channel's stream only while the closing of it is the server's: not before its start is
// reported (that very report does), as a stop then may or may not close it (closeLive), and not once it is closed (a load
// ended by a pick can start late), as it would be closed again. Left out of a stop's, it is the fix's to close (reported):
// noted on the state, as by the playbackstop it may have started, or given way to a copy that holds its place.
function unnameLive(state, player, named) {
    var stream = player && player.streamInfo;
    if (!liveStream(stream) || !state || !state.PlayState || !jellyfinPlayer(player) || !closesLive()) {
        return;
    }
    if (opening(stream).closed || !(named || liveStarted(stream))) {
        state.PlayState.LiveStreamId = null;
        state.__wcfUnnamed = stream;
    }
}

// At a playbackstop: a stream left out of its report (unnameLive) is the fix's to close; the one that names (2221), the
// player's or, for something else picked, the one it had (3627), the server's.
function reported(info) {
    var player = info && info.player, stream = player && (player.streamInfo || player.__wcfHad), state = info && info.state;
    var play = state && state.PlayState;
    if (state && state.__wcfUnnamed) {
        closeLive(state.__wcfUnnamed);
    } else if (liveStream(stream) && play && play.LiveStreamId === stream.liveStreamId && liveStarted(stream)) { // else named as the fixes only watch
        opening(stream).closed = true;
    }
}

var ON_PLACE = -1; // lastMediaInfoQuery of a copy that holds a stream's place (holdPlace): none, to Jellyfin (3789)

// Notes on a player the stream it had (__wcfHad) each time it is given another: playbackManager gives it the new one
// just before its play (1806, 2768), and none just before a playbackstop naming a next item (3627). A channel loaded
// again (a new quality) has the stream the server opened for it at first (1720; MediaInfoHelper.cs v12.4 138-145), but
// where that was asked for on a copy that holds its place, which has none to name: another, though of the same id for an
// M3U channel's. That copy's lastMediaInfoQuery tells, which the new stream is given (1721, 1765).
function noteStreams(player) {
    var stream = player.streamInfo;
    Object.defineProperty(player, 'streamInfo', {
        configurable: true,
        enumerable: true,
        get: function () { return stream; },
        set: function (next) {
            if (isReload(next) && liveStream(next) && next.lastMediaInfoQuery !== ON_PLACE &&
                stream && opening(stream).id === next.liveStreamId) {
                opening(stream).started = liveStarted(stream);
                next.__wcfLive = opening(stream);
            }
            player.__wcfHad = stream;
            stream = next;
        }
    });
}

// ------------------------------------------------------------------ playback: what a player holds, and what was asked for

// Whether an item is a Live TV channel (playbackmanager.js v12.4 2680), whose stream the server may have opened.
function channel(item) {
    return !!item && (item.Type === 'TvChannel' || item.Type === 'LiveTvChannel');
}

// Whether playbackManager has marked the stream player holds as ended (playbackmanager.js v12.4 line 3569): from an
// item's end, or a Stop, until that player is given another stream or let go.
function streamEnded(player) {
    return !!player && !!player.streamInfo && !!player.streamInfo.ended;
}

// The player a nextTrack naming player, or none, is a user's Next for: one of Jellyfin's own whose queue
// playbackManager runs, its item not ended (Jellyfin's own nextTrack comes after an item's end, 3599), outside
// SyncPlay; null for any other nextTrack, and for an item with no Id (a trailer from the web), whose end Jellyfin
// doesn't mark (3563).
function usersNext(pm, player) {
    var p = player || pm.getCurrentPlayer();
    if (pm.syncPlayEnabled || !queuedPlayer(p) || streamEnded(p) || (p.streamInfo && !streamItem(p.streamInfo))) {
        return null;
    }
    return p;
}

// The queue's item that Next, Previous or a queue entry goes on to: method, playbackManager's, and its first argument
// (the player, or the entry).
function queueItemAsked(pm, method, asked) {
    var queue = pm._playQueueManager;
    if (method === 'setCurrentPlaylistItem') {
        return queue.getPlaylist().filter(function (i) { return i.PlaylistItemId === asked; })[0];
    }
    if (method === 'nextTrack') {
        return ((fixing('next-repeat') && nextOnRepeat(pm, asked)) || queue.getNextItemInfo() || {}).item;
    }
    return queue.getPlaylist()[pm.getCurrentPlaylistIndex() - 1];
}

// Whether what server-wait holds has gone unanswered, so that it waits for the server.
function moveWaits() {
    return !!heldMove && !!heldMove.ask;
}

// Whether a press (as above) is no more than a second ask for what waits so. One after an entry picked in the queue, or after
// presses counted from what waits, is for the entry beside that (next-twice).
function asksAgain(pm, method, asked) {
    return moveWaits() && !nextsOwed && !(nextLoad && nextLoad.pick) && queueItemAsked(pm, method, asked) === heldMove.item;
}

// A Next or Previous (method) of the script's own: no press of the user's, so what early-pause keeps stands. owed: the
// presses that go with its load, if it makes one (next-twice).
function moveQueue(pm, method, player, owed) {
    var paused = pauseWanted;
    pm[method](player);
    pauseWanted = paused;
    if (nextLoad) {
        nextsOwed = owed;
    }
}

// The item a stream plays (its Id), if it has one.
function streamItem(streamInfo) {
    return (streamInfo && streamInfo.item && streamInfo.item.Id) || null;
}

var PLAY_SETTLES = 15000; // a play not settled this long after it was asked for no longer counts as under way

// Whether a play is jellyfin-web's theme media (themeMediaPlayer.js playThemeMedia's options).
function themePlay(options) {
    return !!options && !!options.items && options.enableRemotePlayers === false && themeStream(options);
}

// Whether a stream, or a play's options, is of jellyfin-web's theme media (themeMediaPlayer.js v12.4 34-47). A reload's
// stream isn't marked, its item is (playbackmanager.js v12.4 1743-1767, 2353).
function themeStream(stream) {
    var asked = (stream.item && stream.item.playOptions) || stream;
    return asked.aspectRatio === 'cover' && asked.fullscreen === false;
}

// Whether a play's queryOptions (q) ask for a random order.
function randomSort(q) {
    var by = q && (q.SortBy || q.sortBy);
    return (Array.isArray(by) ? by : [by]).some(function (x) { return String(x).toLowerCase() === 'random'; });
}

// Whether a play's options are those of a library's Shuffle button with a filter on: a random sort and no sort order,
// which its Play All sends with the view's sort (ShuffleButton.tsx v12.4 lines 46-53, PlayAllButton.tsx 54-63).
function shufflePressed(options) {
    var q = options.queryOptions;
    return randomSort(q) && q.SortOrder === undefined && q.sortOrder === undefined;
}

// Ticks (1/10,000,000 s) as m:ss.
function clock(ticks) {
    var s = Math.max(0, Math.round((ticks || 0) / 10000000));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
}

// A player's hls.js, ended and off the player. Its destroy can throw (jellyfin-web guards the call,
// htmlMediaHelper.js v12.4 234-245).
function endHls(player, hls) {
    if (player._hlsPlayer === hls) {
        player._hlsPlayer = null;
    }
    attempt('a player\'s play', hls.destroy.bind(hls), []);
}

// A load playbackManager has no more, torn down with no 'stopped': the player's destroy, and before it the hls.js
// that the audio player's destroy leaves running (htmlAudioPlayer/plugin.js v12.4 270-273; its stop ends it,
// htmlMediaHelper.js 347). Under an emptied element that one meets an error, recovers from it
// (handleHlsJsMediaError, 79-110) and plays the song on, with no player for a Stop to reach (seen live on 12.4).
function tearDown(player) {
    if (player._hlsPlayer) {
        endHls(player, player._hlsPlayer);
    }
    player.destroy();
}

// A fix's load ({ player, stream, el }: a stream its player was handed and hasn't started) ended, as playbackManager's
// stop would, with no 'stopped'. Begun all the same (its element made only after this), a film doesn't ask for its page:
// the player reads that of the stream as it begins to play (htmlVideoPlayer/plugin.js v12.4 1126-1133). Loaded again
// since (a new quality), it is that stream the player has. Handed something else since, the player is that one's.
function tearLoad(load) {
    var player = load.player, held = player.streamInfo, again = isReload(held) && held.item === load.stream.item, stream = again ? held : load.stream;
    stream.fullscreen = false;
    if (!held || held === stream) {
        player.streamInfo = null; // as onPlaybackChanging leaves a player it stops
        attempt('a player\'s play', tearDown, [player]);
    }
    silenceOrphan(load); // it would load on
    closeLive(stream);
}

// Rule 8 of skipped-load: the player playbackManager had current with no stream, let go of for item, until something
// starts, or Jellyfin is told it stopped (stopLetGo).
var letGoPlayer = null;

function letPlayerGo(player, item) {
    foundPm._currentPlayer = null;
    letGoPlayer = player;
    if (item && !player.canPlayMediaType(item.MediaType)) {
        attempt('a player\'s play', tearDown, [player]); // as Jellyfin's own stop for another player's item (3626-3631)
    }
}

// Its item was stopped for the picks, and nothing plays now: the queue and the now-playing bar are still that one's, until
// Jellyfin hears the player's 'stopped'.
function stopLetGo() {
    var player = letGoPlayer;
    letGoPlayer = null;
    if (player && !player.streamInfo) {
        foundPm._currentPlayer = player;
        tellStopped(foundPm, player);
    }
}

// A <video> out of the page, of a load a stop ended.
// 1. Never heard again, and nothing of it answered on the player's next item: paused, muted, its autoplay off, and
//    the player's error listener off it (playWithPromise puts it on once the element plays, htmlMediaHelper.js
//    v12.4 211-213, after the stop's destroy took it off).
// 2. Its hls.js, if that load made one that still feeds it (htmlVideoPlayer/plugin.js v12.4 567-582; the one
//    noteHls put on it, else the player's): destroyed, and taken off the player if it is still there. Nobody
//    else ends it once the player has begun another play.
// 3. Emptied (as the player's destroy empties an element it still has), which ends its loading: always after step
//    2, whether the destroy threw or not; without it, only when the source is a file's. A blob: source whose
//    hls.js wasn't found is left as step 1 made it: emptying it under a running hls.js makes errors.
function silence(video, player) {
    video.pause();
    video.muted = true;
    video.autoplay = false;
    if (typeof player.onError === 'function') {
        video.removeEventListener('error', player.onError);
    }
    var hls = video.__wcfHls || player._hlsPlayer, own = !!hls && hls.media === video;
    if (own) {
        endHls(player, hls);
    }
    if (own || String(video.currentSrc || '').indexOf('blob:') !== 0) {
        video.removeAttribute('src');
        video.load();
    }
}

// The element one of jellyfin-web's two players has in the page.
function loadElement(player) {
    return document.querySelector(player.id === 'htmlvideoplayer' ? '.videoPlayerContainer video' : '.mediaPlayerAudio');
}

// The element of an ended load (load, if there is one), given its source after the stop took it out
// of the page (the play was waiting for it): out of the player's reach, and it would play there.
function silenceOrphan(load) {
    var el = load && load.el;
    if (el && !el.isConnected && hasSource(el)) {
        silence(el, load.player);
    }
}

// The tracks and bitrate playbackManager keeps on a player for its stream (getPlayerData returns the player
// itself): what changeStream asks the server for at the next change, and what the menus and progress reports show.
// setOnly: only those it holds (none for one left to the server, whose default plays).
var STREAM_TRACKS = ['audioStreamIndex', 'subtitleStreamIndex', 'secondarySubtitleStreamIndex'];
var STREAM_CHOICES = STREAM_TRACKS.concat('maxStreamingBitrate');

function streamChoices(player, setOnly) {
    var choices = {};
    STREAM_CHOICES.forEach(function (key) {
        if (!setOnly || (player[key] !== undefined && player[key] !== null)) {
            choices[key] = player[key];
        }
    });
    return choices;
}

function putStreamChoices(player, choices) {
    if (choices) {
        Object.keys(choices).forEach(function (key) {
            player[key] = choices[key];
        });
    }
}

// ------------------------------------------------------------------ playback: hooks into plays and events

// run(step) (a fix's handler), step() handing on to next() (Jellyfin's own, or the handler before): the handler
// failing goes on as if that fix weren't there, listed as what: before it calls step(), next() then; after, step()'s
// answer. Only next()'s own error reaches the caller. For onPlay and onTrigger.
function handOver(what, run, next) {
    var called = false, threw = false, error, result;
    var step = function () {
        called = true;
        threw = false;
        try {
            return (result = next());
        } catch (x) {
            threw = true;
            error = x;
            throw x;
        }
    };
    try {
        return run(step);
    } catch (e) {
        if (threw && Object.is(e, error)) {
            throw e; // next()'s own
        }
        hookFailed(what, e);
        if (threw) {
            throw error;
        }
        return called ? result : step();
    }
}

// A player's play(streamInfo), as playbackManager hands it each stream (the app's ExoPlayer: play(options), the
// items it plays itself): each fix that steps into it does so once per player (mark: set on the player), every fix
// through the player's one wrapper of it (chainMethod; a second one over another script's wrapper put in between).
// handler(streamInfo, play, player) runs for each play, play() being the play before it (Jellyfin's own, or an
// earlier fix's part) for that very call; the handler's answer is the play's. A later fix's handler runs first, and
// one asked to be (first) before them all. A
// handler failing lets the play go on as if that fix weren't there (handOver). Whether it stepped in now.
function onPlay(player, mark, handler, first) {
    if (!player || typeof player.play !== 'function' || player[mark]) {
        return false;
    }
    player[mark] = true;
    return chainMethod(player, 'play', function (before) {
        return function () {
            var self = this, args = arguments;
            return handOver('a player\'s play', function (play) {
                return handler(args[0], play, player);
            }, function () {
                return before.apply(self, args);
            });
        };
    }, null, first);
}

// A play's answer (result, a promise), unless withheld() says as it comes that Jellyfin isn't to have it: then none
// ever does.
function answerUnless(result, withheld) {
    if (!result || typeof result.then !== 'function') {
        return result;
    }
    return result.then(function (v) {
        return withheld() ? new Promise(noop) : v;
    }, function (e) {
        if (withheld()) {
            return new Promise(noop);
        }
        throw e;
    });
}

// Whether anything listens to obj's type events (jellyfin-web's Events keeps the listeners in obj._callbacks).
function listening(obj, type) {
    var list = obj && obj._callbacks && obj._callbacks[type];
    return !!list && list.length > 0;
}

// Hands Jellyfin a player's 'stopped', which its own stop didn't fire (it holds nothing), as at playbackManager's own stop:
// nothing next (4070). onPlaybackStopped (3534-3594) empties the queue and lets the player go.
function tellStopped(pm, player) {
    pm._playNextAfterEnded = false;
    try {
        window.Events.trigger(player, 'stopped', [{ src: null }]);
    } catch (e) { /* Jellyfin's stop failed part way: as far as it got (the queue reset, playbackstop sent) */ }
}

// jellyfin-web's event dispatch, Events.trigger (src/utils/events.ts): every module triggers through the one Events
// object that window.Events also holds, so a change to its trigger reaches them all. The fixes that step into one
// event type's dispatch share one wrapper, put in place by the first of them: handler(obj, args, dispatch) runs for
// that type, dispatch() being Jellyfin's own trigger for that very call, and every other event goes to Jellyfin's
// trigger unchanged. Put in place once jellyfin-web sets window.Events (whenSet); never where it has no trigger. A
// second handler for a type runs first, its dispatch() going on to the one before.
// A handler's own failure must never reach the code that fired the event: Jellyfin fires some of these inside its
// own promise chains (playbackManager moving to the next episode), where a throw rejects the play and shows "There
// was an error processing the request". So each handler fails as if it weren't there (handOver): the event goes
// on to the handler before it, or Jellyfin's own trigger, and only an error out of Jellyfin's own listeners goes on
// as it would. A handler that runs the listeners itself, without dispatch(), must not throw after that.
var triggerHandlers = Object.create(null), triggerWrapper = null;

function onTrigger(type, handler) {
    whenSet('Events', function (ev) {
        addTrigger(ev, type, handler);
    });
}

function addTrigger(ev, type, handler) {
    if (typeof ev.trigger !== 'function') {
        return;
    }
    if (!triggerWrapper) {
        var original = ev.trigger;
        triggerWrapper = ev.trigger = keepMarks(function (obj, eventType, args) {
            var handle = triggerHandlers[eventType];
            if (!handle) {
                return original.apply(this, arguments);
            }
            var self = this, call = arguments;
            return handle(obj, args, function () {
                return original.apply(self, call);
            });
        }, original);
    }
    var before = triggerHandlers[type], what = 'the event ' + type;
    triggerHandlers[type] = function (obj, args, dispatch) { // each handler on its own (handOver)
        return handOver(what, function (next) {
            return handler(obj, args, next);
        }, !before ? dispatch : function () {
            return before(obj, args, dispatch);
        });
    };
}
