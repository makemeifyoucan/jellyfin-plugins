'use strict';
// tools/fake-jellyfin.js where it once differed from jellyfin-web 12.4: each section pins one such place to 12.4's
// behaviour, citing the lines of src/components/playback/playbackmanager.js (v12.4) it follows, with a small stand-in
// for DogEar's player (DogEar's own suites test DogEar's player on the fake), alone or in a list beside Jellyfin's own
// audio player (tools/fake-jellyfin-players.js).
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin-differences.test.js
// FAKE_JELLYFIN=<file>: another copy of the fake (the one before a fix, to see the fix's test fail on it).
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, thrown, book and song items, the stand-in for DogEar's player, setup, beside)
//   The current player (Plugin TODOs all-bug-fake-jellyfin-current-player):
//     currentItem answers for the player given; onPlaybackChanging reads the current player's item first; a stop with
//     nothing next removes only the current player; Jellyfin's player pauses; pause, unpause and playPause reach the
//     player given; a refused play destroys the current player
//   The media element and the server (all-bug-fake-jellyfin-differences):
//     an empty src loads nothing; a play that always fails ends in 'playbackerror'; an audio HLS transcode's address
//   The media element (all-bug-fake-failed-play-reads-playing): a play whose source fails
//   Found in review, most of them about Jellyfin's own audio player beside it:
//     paused once stopped, ended or destroyed; a destroyed one reports no end; a play with another device's player
//     current; onPlaybackChanging reads the state first; currentMediaSource and playMethod; isPlaying; before its first
//     play; destroyed when playback leaves it; a stop after destroy is reported;
//     destroyed by a stop with nothing next
//   Skips and speeds (all-bug-fake-jellyfin-speed-skips): fastForward, rewind, seekRelative and setPlaybackRate reach
//   the player named
//   The play path (all-bug-fake-jellyfin-book-path): a Book plays by its address; a picked version: the player is given
//   a copy of the item; a play's aspectRatio, carried to the player
//   The items' wait (all-bug-fake-jellyfin-items-gate-given-items): only where 12.4 asks the server before the start
//   Another device made current (all-bug-fake-jellyfin-remote-autoplay): what plays here goes on there
//   Session ids (all-bug-fake-own-play-session-id): what a player tells itself, in its state and its reports; a
//   start's report; a change of stream asks the server to stop the old conversion
//   the run
// First, before jsdom: the run's timers on the virtual clock (tools/virtual-clock.js), as in the suites that use the fake.
const virtualClock = require('../virtual-clock');
const path = require('path');
const { JSDOM } = require('jsdom');
const { checks } = require('../checks');
const { makePlaybackManager, eventsOf, installFakeMedia, makeDeps } = require(process.env.FAKE_JELLYFIN ? path.resolve(process.env.FAKE_JELLYFIN) : '../fake-jellyfin');
const { makeHtmlAudioPlayer } = require('../fake-jellyfin-players');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });

// ---- shared helpers

// Lets the fake's server round trips and queued events run: each turn is one setTimeout(0).
const turns = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
// What f throws (its message), or null.
function thrown(f) {
    try {
        f();
        return null;
    } catch (e) {
        return String((e && e.message) || e);
    }
}
const book = id => ({ Id: id, Name: 'Book ' + id, Type: 'AudioBook', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 36000000000, Container: 'm4b', AudioCodec: 'aac' });
const song = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' });

// Another device's player, keeping the options of each play it is asked for, and its target.
function remoteOf(t) {
    const asked = [];
    return { name: 'Remote', id: 'remote', isLocalPlayer: false, asked, play: o => { asked.push(o); return t.window.Promise.resolve('sent'); } };
}
const target = { id: 'sessB', deviceName: 'B', supportedCommands: [] };

// DogEar's player, as far as playbackManager sees it: it plays books (AudioBook items) only. Its stop reports 'stopped',
// as an HTML player's does.
function standIn(window, Events) {
    const p = {
        name: 'Stand-in Audio Player', id: 'standinplayer', useServerPlaybackInfoForAudio: true, isLocalPlayer: true, isPaused: false, destroys: 0, stops: 0,
        canPlayMediaType: type => type === 'Audio',
        canPlayItem: item => item.Type === 'AudioBook',
        gate: null, // a promise, to hold every play's device profile (the fake asks this player's for every play) until it settles
        getDeviceProfile: () => (p.gate || window.Promise.resolve()).then(() => ({ DirectPlayProfiles: [{ Type: 'Audio' }] })),
        play: () => { p.isPaused = false; return window.Promise.resolve(); },
        stop() {
            p.stops++;
            Events.trigger(p, 'stopped');
            return window.Promise.resolve();
        },
        destroy() { p.destroys++; },
        currentSrc: () => (p.streamInfo ? p.streamInfo.url : null),
        currentTime: () => 0,
        duration: () => 3600,
        getVolume: () => 1, setVolume() {},
        isMuted: () => false,
        paused: () => p.isPaused,
        pause() { p.isPaused = true; },
        unpause() { p.isPaused = false; }
    };
    return p;
}

// A page with the fake's playbackManager and the stand-in, its one player.
function setup(options) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const Events = eventsOf(window);
    const player = standIn(window, Events);
    return { window, Events, player, pm: makePlaybackManager(window, player, Object.assign({ errorDelay: 0 }, options)) };
}

// A page with a list of players: the stand-in, which takes the books, and Jellyfin's own audio player (own), which takes
// the songs, on a TV, where a stop is over at once (no fade). plays: the ids of the songs it was given; own.destroys: how
// many times it was destroyed; ended(): its song plays to its end.
function beside(options) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const media = installFakeMedia(window);
    media.defaultDuration = 180;
    const Events = eventsOf(window);
    const player = standIn(window, Events), plays = [];
    const deps = makeDeps(window, null, { profile: { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }], TranscodingProfiles: [] } });
    const own = makeHtmlAudioPlayer(window, deps, { tv: true });
    const { play, destroy } = own;
    own.play = info => { plays.push(info.item.Id); return play.call(own, info); };
    own.destroys = 0;
    own.destroy = () => { own.destroys++; return destroy.call(own); };
    const pm = makePlaybackManager(window, null, Object.assign({ errorDelay: 0, players: [player, own] }, options));
    deps.playbackManager = pm;
    return { window, Events, player, own, plays, pm, ended: () => media.finish(window.document.querySelector('.mediaPlayerAudio')) };
}

// ---- currentItem answers for the player given

// playbackmanager.js 734-745: no player given throws; a player that can tell (player.currentItem) is asked; else its
// player data's streamInfo (getPlayerData, 2163-2179, returns the player itself; a player with no name throws there).
async function currentItemOfThePlayerGiven() {
    const name = 'currentItem: ';
    const t = beside();
    check(name + 'with no player given, it throws', thrown(() => t.pm.currentItem()) === 'player cannot be null');
    await t.pm.play({ items: [book('b1')] });
    await turns();
    check(name + "the stand-in's book, for the stand-in", (t.pm.currentItem(t.player) || {}).Id === 'b1');
    check(name + "nothing, for Jellyfin's player, which holds nothing", t.pm.currentItem(t.own) === null);
    await t.pm.play({ items: [song('s1')] });
    await turns();
    check(name + "the song, for Jellyfin's player playing it", (t.pm.currentItem(t.own) || {}).Id === 's1', t.plays);
    check(name + 'nothing, for the stand-in, stopped for the song', t.pm.currentItem(t.player) === null);
    const one = setup(); // a player that is in no list
    const telling = { name: 'Telling', currentItem: () => ({ Id: 'told' }), streamInfo: { item: { Id: 'data' } } };
    check(name + 'a player with its own currentItem is asked', (one.pm.currentItem(telling) || {}).Id === 'told');
    check(name + 'a player with no name that cannot tell throws', thrown(() => one.pm.currentItem({ streamInfo: { item: { Id: 'data' } } })) === 'player name cannot be null');
}

// ---- onPlaybackChanging reads the current player's item first, whichever player it is

// playbackmanager.js 3614-3617: onPlaybackChanging reads currentItem(activePlayer).ServerId before it stops anything.
// Jellyfin's player stopped for a book stays current with nothing loaded until the book starts (onPlaybackStarted); a
// second play in that time throws there, synchronously in playAfterBitrateDetect (2643-2646), so not in
// onPlaybackRejection's catch (2409-2410) but in playInternal's last one, which swallows it (2412-2416): nothing plays.
async function changingReadsTheCurrentItem() {
    const name = "onPlaybackChanging, Jellyfin's player current with nothing loaded: ";
    const t = beside();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    let open;
    t.player.gate = new t.window.Promise(resolve => { open = resolve; });
    t.pm.play({ items: [book('b1')] });
    await turns();
    check(name + "(Jellyfin's player stopped for the book, still current, holds nothing)",
        t.pm.getCurrentPlayer() === t.own && t.pm.currentItem(t.own) === null && t.pm.stops.length === 1, t.pm.stops.length);
    const stops = t.pm.stops.length;
    t.pm.play({ items: [song('s2')] });
    await turns();
    check(name + 'a second play throws, swallowed', t.pm.failedPlays.length === 1 && t.pm.failedPlays[0].itemId === 's2', t.pm.failedPlays);
    check(name + 'and stops nothing', t.pm.stops.length === stops, t.pm.stops.length);
    open();
    await turns();
    check(name + 'the song never plays', t.plays.join() === 's1', t.plays);
    check(name + 'the book plays', t.pm.getCurrentPlayer() === t.player && (t.pm.currentItem(t.player) || {}).Id === 'b1');
}

// ---- a stop with nothing next removes only the current player

// playbackmanager.js 3586-3590: onPlaybackStopped with no next player calls removeCurrentPlayer(player), which clears
// the current player only when the one that stopped is it (by id), or none is current (945-951).
async function stopRemovesOnlyTheCurrentPlayer() {
    const name = 'a stop with nothing next: ';
    const t = beside();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    const changes = [];
    t.Events.on(t.pm, 'playerchange', (e, p) => changes.push(p && p.id));
    t.Events.trigger(t.player, 'stopped');
    await turns();
    check(name + "the stand-in's, Jellyfin's player current: it stays current", t.pm.getCurrentPlayer() === t.own && !changes.length, changes);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    changes.length = 0;
    t.ended();
    await turns();
    check(name + "Jellyfin's player's, the stand-in current: it stays current", t.pm.getCurrentPlayer() === t.player && !changes.length, changes);
    t.Events.trigger(t.player, 'stopped');
    await turns();
    check(name + "the current player's: none is current", t.pm.getCurrentPlayer() === null && changes.length === 1 && changes[0] === null, changes);
}

// ---- Jellyfin's player pauses

// playbackmanager.js 4102-4118: paused, pause and unpause call the player's own (htmlAudioPlayer/plugin.js 487-513: its
// element's; 'pause' and 'unpause' passed on, 355-361).
async function jellyfinPlayerPauses() {
    const name = "Jellyfin's player current: ";
    const t = beside();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    const heard = [];
    t.Events.on(t.own, 'pause', () => heard.push('pause'));
    t.Events.on(t.own, 'unpause', () => heard.push('unpause'));
    let paused = [];
    const error = thrown(() => {
        paused.push(t.pm.paused());
        t.pm.pause();
        paused.push(t.pm.paused());
    });
    await turns();
    check(name + "pause pauses it ('pause' heard)", !error && paused.join() === 'false,true' && heard.join() === 'pause', { error, paused, heard });
    paused = [];
    const again = thrown(() => {
        t.pm.unpause();
        paused.push(t.pm.paused());
    });
    await turns();
    check(name + "unpause plays it ('unpause' heard)", !again && paused.join() === 'false' && heard.join() === 'pause,unpause', { again, paused, heard });
    check(name + 'the stand-in untouched', t.player.isPaused === false);
}

// ---- pause, unpause and playPause reach the player given

// playbackmanager.js 4088-4118: the player given, or the current one when the argument is undefined (a default
// parameter: a null reaches nobody); playPause calls the player's own playPause when it has one (4090-4092), else
// this.unpause or this.pause with that player.
async function pauseReachesThePlayerGiven() {
    const name = 'the stand-in current, ';
    const t = beside();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    t.pm._currentPlayer = t.player; // by hand, so the song stays loaded: its element can play
    t.pm.pause(t.own);
    check(name + "pause(Jellyfin's player, playing a song): that player pauses, not the stand-in", t.own.paused() && !t.player.isPaused && t.pm.paused(t.own) === true);
    t.player.isPaused = true;
    t.pm.unpause(t.own);
    check(name + "unpause(Jellyfin's player): that player plays, not the stand-in", !t.own.paused() && t.player.isPaused && t.pm.paused(t.own) === false);
    t.player.isPaused = false;
    await turns();
    t.pm.pause(null);
    check(name + 'pause(null): no player pauses', !t.player.isPaused && !t.own.paused());
    t.pm.playPause(t.own);
    check(name + "playPause(Jellyfin's player): that player pauses, not the stand-in", t.own.paused() && !t.player.isPaused);
    const asked = [];
    t.pm.pause = function (p) { asked.push(p && p.id); };
    t.pm.playPause();
    check(name + "playPause(): pause asked, through the object, for the stand-in", asked.join() === 'standinplayer', asked);
    let own = 0;
    const toggling = { id: 'toggling', paused: () => false, pause() {}, unpause() {}, playPause() { own++; return 'its own'; } };
    t.pm.attach(toggling);
    const answer = t.pm.playPause(toggling);
    check(name + "playPause(a player with its own playPause): its own is called", own === 1 && answer === 'its own' && asked.length === 1, { own, answer, asked });
}

// ---- a refused play destroys the current player

// playbackmanager.js 2436-2452: onPlaybackRejection calls cancelPlayback (2419-2428), which destroys the current
// player, whichever it is, and removes it (removeCurrentPlayer, 945-951), then announces 'playbackcancelled'.
async function rejectionDestroysTheCurrentPlayer() {
    const name = 'a play refused on its way, ';
    const t = beside();
    const refused = p => { p.getDeviceProfile = () => t.window.Promise.reject(new Error('refused')); };
    const cancelled = [];
    t.Events.on(t.pm, 'playbackcancelled', () => cancelled.push(t.pm.getCurrentPlayer()));
    await t.pm.play({ items: [song('s1')] });
    await turns();
    refused(t.own);
    await t.pm.play({ items: [song('s2')] });
    await turns();
    check(name + "Jellyfin's player current: it is destroyed, not the stand-in, and none is current",
        t.own.destroys === 1 && t.player.destroys === 0 && t.pm.getCurrentPlayer() === null, { own: t.own.destroys, standIn: t.player.destroys });
    check(name + "Jellyfin's player current: 'playbackcancelled' after it is removed, the message shown",
        cancelled.length === 1 && cancelled[0] === null && t.pm.messages.includes('ErrorDefault'), { cancelled: cancelled.length, messages: t.pm.messages });
    await t.pm.play({ items: [book('b1')] });
    await turns();
    refused(t.player);
    await t.pm.play({ items: [book('b2')] });
    await turns();
    check(name + 'the stand-in current: it is destroyed, and none is current',
        t.own.destroys === 1 && t.player.destroys === 1 && t.pm.getCurrentPlayer() === null, { own: t.own.destroys, standIn: t.player.destroys });
}

// playbackmanager.js 2650-2657: an item no player takes ends in cancelPlayback too (2652), before the message.
async function noPlayerCancelsPlayback() {
    const name = 'an item no player takes, the stand-in current: ';
    const t = setup();
    const cancelled = [];
    t.Events.on(t.pm, 'playbackcancelled', () => cancelled.push(t.pm.getCurrentPlayer()));
    await t.pm.play({ items: [book('b1')] });
    await turns();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    check(name + 'the stand-in is destroyed, and none is current', t.player.destroys === 1 && t.pm.getCurrentPlayer() === null, t.player.destroys);
    check(name + "'playbackcancelled', then the message", cancelled.length === 1 && cancelled[0] === null && t.pm.messages.join() === 'ErrorPlayerNotFound',
        { cancelled: cancelled.length, messages: t.pm.messages });
}

// ---- an empty src loads nothing

// An <audio> of the fake's, playing 5 s into a source; events() and fetched() tell what happens to it next.
async function playingElement() {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const media = installFakeMedia(dom.window);
    media.defaultDuration = 600;
    const el = dom.window.document.createElement('audio');
    dom.window.document.body.appendChild(el);
    el.src = 'http://srv/Audio/s1/stream.mp3';
    el.play();
    await turns();
    media.advance(el, 5);
    const from = media.log.length, loads = media.loads.length;
    return {
        media, el, loads,
        events: () => media.log.slice(from).filter(e => e.el === el).map(e => e.type),
        fetched: () => media.loads.slice(loads).map(l => l.url)
    };
}

// The fake's media element, not playbackManager: jellyfin-web's players stop by pausing the element, then resetSrc
// (src/components/htmlMediaHelper.js 188-192: src = '', then removeAttribute('src')). The HTML spec's load algorithm
// ('abort' for an element loading or loaded, 'emptied', 'timeupdate' when the position moves), then its resource
// selection after a stable state: an empty src fails with the attribute (error code 4, MEDIA_ERR_SRC_NOT_SUPPORTED,
// 'error', nothing fetched); a src removed before then selects nothing (NETWORK_EMPTY). Chromium 158 does the same.
async function emptySrcLoadsNothing() {
    const name = 'an empty src, on a playing element: ';
    const alone = await playingElement();
    check(name + '(it plays)', !alone.el.paused && alone.el.readyState === 4 && alone.el.currentTime === 5);
    alone.el.src = '';
    const atOnce = alone.el.networkState;
    await turns();
    check(name + "src = '' alone: 'abort', 'emptied', 'timeupdate', then 'loadstart' and 'error'",
        alone.events().join() === 'abort,emptied,timeupdate,loadstart,error', alone.events());
    check(name + "src = '' alone: NETWORK_NO_SOURCE at once and after, error code 4, nothing fetched, nothing loaded",
        atOnce === 3 && alone.el.networkState === 3 && (alone.el.error || {}).code === 4 && !alone.fetched().length
        && alone.el.readyState === 0 && alone.el.paused && isNaN(alone.el.duration),
        { atOnce, networkState: alone.el.networkState, error: alone.el.error, fetched: alone.fetched(), readyState: alone.el.readyState });
    const reset = await playingElement();
    reset.el.src = '';
    const before = reset.el.networkState;
    reset.el.removeAttribute('src');
    await turns();
    check(name + "src = '' then removeAttribute('src'): 'abort', 'emptied', 'timeupdate', and nothing more",
        reset.events().join() === 'abort,emptied,timeupdate', reset.events());
    check(name + "src = '' then removeAttribute('src'): NETWORK_NO_SOURCE, then NETWORK_EMPTY, no error, nothing fetched",
        before === 3 && reset.el.networkState === 0 && reset.el.error === null && !reset.fetched().length && reset.el.readyState === 0,
        { before, networkState: reset.el.networkState, error: reset.el.error, fetched: reset.fetched() });
    for (const [label, t] of [["src = ''", alone], ["src = '' then removeAttribute('src')", reset]]) {
        const from = t.events().length;
        t.el.src = 'http://srv/Audio/s2/stream.mp3';
        let played = false;
        t.el.play().then(() => { played = true; }, () => {});
        await turns();
        const later = t.events().slice(from);
        check(name + 'after ' + label + ', a real src loads and plays',
            t.fetched().join() === 'http://srv/Audio/s2/stream.mp3' && played && t.el.readyState === 4 && t.el.error === null
            && later.includes('loadstart') && later.includes('loadedmetadata') && later.includes('playing'), { fetched: t.fetched(), played, later });
    }
}

// ---- a play that always fails ends in 'playbackerror'

// playbackmanager.js 3496-3532: onPlaybackError retries (changeStream) while the stream's URL lacks
// allowvideostreamcopy=false or allowaudiostreamcopy=false (enablePlaybackRetryWithTranscoding, 3484-3487): the first
// retry asks AllowVideoStreamCopy false (a local item: tryVideoStreamCopy false, 3514-3523), the second both false
// (3522), and getPlaybackInfo sends them (470-475). 12.4's server (Jellyfin.Api/Controllers/MediaInfoController.cs
// 164-165: null is true; Jellyfin.Api/Helpers/MediaInfoHelper.cs 327-335) ends the transcode URL with
// &allowVideoStreamCopy=false and &allowAudioStreamCopy=false. So the play and two retries, then 'playbackerror'.
async function failingPlayGivesUp() {
    const name = 'a play whose every source fails: ';
    const t = setup();
    const failing = () => t.window.Promise.reject(new t.window.DOMException('no supported source', 'NotSupportedError'));
    t.player.play = failing;
    const heard = [];
    t.Events.on(t.pm, 'playbackerror', (e, type) => heard.push(type));
    await t.pm.play({ items: [book('b1')] });
    await turns(80);
    const urls = t.pm.streamInfos.map(si => si.url);
    t.player.play = () => t.window.Promise.resolve(); // the parent's fake retries without end: let it end
    const ends = urls.map(u => (/[?&]TranscodeReasons=[^&]*(.*)$/.exec(u) || [])[1]);
    check(name + 'it plays three times: direct, then two transcodes', urls.length === 3 && /\/stream\.m4b\?Static=true/.test(urls[0])
        && !/TranscodeReasons/.test(urls[0]), urls);
    check(name + 'the first retry\'s URL ends with allowVideoStreamCopy=false, the second\'s with both',
        ends[1] === '&allowVideoStreamCopy=false' && ends[2] === '&allowVideoStreamCopy=false&allowAudioStreamCopy=false', urls);
    check(name + "then 'playbackerror', once, and the error shown", heard.join() === 'MEDIA_NOT_SUPPORTED'
        && t.pm.errors.map(e => e.retried).join() === 'true,true,false' && t.pm.messages.includes('PlaybackError.MEDIA_NOT_SUPPORTED'),
        { heard, errors: t.pm.errors, messages: t.pm.messages });
}

// ---- an audio HLS transcode's address

// 12.4's server builds a transcode's URL in StreamInfo.ToUrl (MediaBrowser.Model/Dlna/StreamInfo.cs 885-908):
// /audio/<id>/master.m3u8 for HLS; jellyfin-web plays mediaSource.TranscodingUrl on the server's address
// (playbackmanager.js 2904-2908), as application/x-mpegURL.
async function hlsTranscodeUrl() {
    const name = 'an audio HLS transcode: ';
    const t = setup({ answer: () => 'Transcode' });
    t.player.getDeviceProfile = () => t.window.Promise.resolve({
        DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Audio', Context: 'Streaming', Protocol: 'hls', Container: 'ts', AudioCodec: 'aac' }]
    });
    await t.pm.play({ items: [book('b1')] });
    await turns();
    const si = t.pm.streamInfos[0] || {};
    check(name + 'the server\'s address, /audio/<id>/master.m3u8', /^http:\/\/srv\/audio\/b1\/master\.m3u8\?/.test(si.url || '')
        && si.mimeType === 'application/x-mpegURL' && si.playMethod === 'Transcode', { url: si.url, mimeType: si.mimeType });
}

// ---- a play whose source fails

// What the fake's header says of it, seen in Chromium 159 and Firefox 153: a <video> in the page given an address that
// answers 404 and play() called at once; the same in Chromium for an <audio>, a refused connection and a file that isn't
// media, with autoplay or without. (Both browsers send 'loadstart' after 'play' and 'waiting': the fake's load starts at once.)
async function aPlayWhoseSourceFails() {
    const run = async (how, pauses = true) => {
        const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
        const media = installFakeMedia(dom.window), el = dom.window.document.createElement('video'), log = [];
        const note = text => log.push(text + (el.paused ? ' (paused)' : ''));
        media.pausesFailedPlay = pauses;
        media.fails = url => (/bad/.test(url) ? 4 : 0);
        media.defaultDuration = 600;
        dom.window.document.body.appendChild(el);
        media.onevent = (e, type) => note(type);
        el.addEventListener('error', () => Promise.resolve().then(() => note('a microtask of its listener')));
        how(el, () => el.play().then(() => note('played'), e => note('rejected ' + e.name)));
        await turns();
        return log.join(', ');
    };
    const pinned = (name, got, expected) => check('a play whose source fails: ' + name, got === expected, got);
    const plain = (el, play) => { el.src = 'http://srv/bad'; play(); };
    const paused = 'loadstart, play, waiting, error (paused), a microtask of its listener (paused), rejected NotSupportedError (paused), timeupdate (paused), pause (paused)';
    pinned("Chromium has paused it at its 'error', then 'timeupdate' and 'pause'", await run(plain), paused);
    pinned('Firefox leaves it not paused', await run(plain, false), 'loadstart, play, waiting, error, a microtask of its listener, rejected NotSupportedError');
    pinned('nothing played: paused before and after, no event more', await run(el => { el.src = 'http://srv/bad'; }), 'loadstart (paused), error (paused), a microtask of its listener (paused)');
    pinned("a pause() from an 'error' listener changes nothing", await run((el, play) => { plain(el, play); el.addEventListener('error', () => el.pause()); }), paused);
    pinned("a new source from an 'error' listener, played: only the first play is rejected", await run((el, play) => {
        plain(el, play);
        el.addEventListener('error', () => { el.src = 'http://srv/good'; play(); });
    }), 'loadstart, play, waiting, error, a microtask of its listener, rejected NotSupportedError, emptied, loadstart, play, waiting, durationchange, loadedmetadata, loadeddata, canplay, playing, played, canplaythrough');
}

// ---- Jellyfin's player is paused once stopped, ended or destroyed

// htmlAudioPlayer/plugin.js (12.4): its stop (236-268) pauses its element, then onEndedInternal (htmlMediaHelper.js
// 342-361) resets its src (resetSrc, 188-192), whose load drops the queued 'pause'; an end fires the element's 'pause'
// (passed on, 359-361) in the task of its 'ended', then onEndedInternal; destroy (270-273) unbinds the element's events
// and resets its src. paused() is the element's (506-513). A play's src load leaves the element paused, and its play()
// fires 'play', passed on as 'unpause' (355-357), whatever it was before.
async function jellyfinPlayerPausedWhenOver() {
    const name = "Jellyfin's player: ";
    const t = beside();
    const heard = [];
    t.Events.on(t.own, 'pause', () => heard.push('pause'));
    t.Events.on(t.own, 'unpause', () => heard.push('unpause'));
    t.Events.on(t.pm, 'playbackstart', () => heard.push('playbackstart'));
    const since = n => heard.slice(n).join();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    check(name + "a play: 'unpause', before 'playbackstart'", since(0) === 'unpause,playbackstart' && t.own.paused() === false, heard);
    let n = heard.length;
    t.pm.pause(t.own);
    await turns();
    n = heard.length;
    await t.pm.play({ items: [song('s2')] });
    await turns();
    check(name + "a play while it is paused: 'unpause' (the stop for it gives no 'pause')", since(n) === 'unpause,playbackstart' && t.own.paused() === false, heard.slice(n));
    n = heard.length;
    await t.pm.stop();
    await turns();
    check(name + "stopped: paused, no 'pause'", t.pm.paused(t.own) === true && since(n) === '', heard.slice(n));
    await t.pm.play({ items: [song('s3')] });
    await turns();
    n = heard.length;
    t.ended();
    const atOnce = since(n);
    await turns();
    check(name + "ended: paused, its 'pause' at once", t.pm.paused(t.own) === true && atOnce === 'pause' && since(n) === 'pause', heard.slice(n));
    await t.pm.play({ items: [song('s4')] });
    await turns();
    n = heard.length;
    t.own.destroy();
    await turns();
    check(name + "destroyed: paused, no 'pause'", t.pm.paused(t.own) === true && since(n) === '', heard.slice(n));
    t.pm.unpause(t.own);
    await turns();
    check(name + "destroyed: its element's events unbound, an unpause heard by none", since(n) === '', heard.slice(n));
}

// ---- a destroyed Jellyfin's player reports no end

// htmlAudioPlayer/plugin.js (12.4) 270-273: destroy unbinds its element's events and resets its src, so no end reaches
// it (onEnded, 320-322) until its next play binds them again (111-114).
async function destroyedReportsNoEnd() {
    const name = "Jellyfin's player destroyed: ";
    const t = beside();
    await t.pm.play({ items: [song('s1'), song('s2')] });
    await turns();
    t.own.destroy();
    const stops = t.pm.stops.length;
    t.ended();
    await turns();
    check(name + 'an end reports no stop, the queue kept', t.pm.stops.length === stops && t.pm.playlist.length === 2 && t.plays.join() === 's1',
        { stops: t.pm.stops.length - stops, playlist: t.pm.playlist.length, plays: t.plays });
    await t.pm.play({ items: [song('s3')] });
    await turns();
    const again = t.pm.stops.length;
    t.ended();
    await turns();
    check(name + 'after its next play, an end reports its stop', t.pm.stops.length === again + 1 && t.pm.getCurrentPlayer() === null, t.pm.stops.length - again);
}

// ---- a play with another device's player current is that player's

// playbackmanager.js 2115-2126 (an async function): with a player current that isn't local, enableRemotePlayers false
// throws 'Remote players are disabled'; otherwise the play is the current player's play(options). Nothing local plays.
async function playWithARemotePlayer() {
    const name = "a play, another device's player current: ";
    const t = setup();
    const remote = remoteOf(t), asked = remote.asked;
    t.pm.setActivePlayer(remote, target);
    const o = { items: [book('b1')] };
    const answer = await t.pm.play(o);
    await turns();
    check(name + 'its play() is given the options, and answers', asked.length === 1 && asked[0] === o && answer === 'sent', { asked: asked.length, answer });
    check(name + 'nothing plays here, nothing fails', !t.pm.streamInfos.length && !t.pm.failedPlays.length
        && t.pm.getCurrentPlayer() === remote, { streams: t.pm.streamInfos.length, failed: t.pm.failedPlays });
    const why = p => p.then(() => null, e => String((e && e.message) || e));
    const disabled = await why(t.pm.play({ items: [book('b2')], enableRemotePlayers: false }));
    check(name + "enableRemotePlayers false: rejected, 'Remote players are disabled'", disabled === 'Remote players are disabled' && asked.length === 1, disabled);
    delete remote.play;
    const none = await why(t.pm.play({ items: [book('b3')] }));
    check(name + 'a player without play(): rejected', !!none && !t.pm.streamInfos.length && !t.pm.failedPlays.length, { none, failed: t.pm.failedPlays });
}

// ---- onPlaybackChanging reads the player's state before its item

// playbackmanager.js 3614-3617: getPlayerState(activePlayer) first, then currentItem(activePlayer).ServerId, which
// throws for a player current with nothing loaded: the state is read all the same.
async function changingReadsTheStateFirst() {
    const name = 'onPlaybackChanging, the stand-in current with nothing loaded: ';
    const t = setup();
    let reads = 0;
    t.player.getVolume = () => { reads++; return 1; };
    t.pm.setActivePlayer(t.player);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    check(name + 'its state read, then the throw (swallowed)', reads === 1 && t.pm.failedPlays.length === 1 && !t.pm.streamInfos.length,
        { reads, failed: t.pm.failedPlays });
}

// ---- currentMediaSource and playMethod answer for the player given

// playbackmanager.js 747-770: as currentItem (734-745): no player given throws; a player that can tell
// (player.currentMediaSource, player.playMethod) is asked; else its player data's streamInfo.
async function mediaSourceOfThePlayerGiven() {
    const name = 'currentMediaSource and playMethod: ';
    const t = beside();
    check(name + 'with no player given, they throw', thrown(() => t.pm.currentMediaSource()) === 'player cannot be null'
        && thrown(() => t.pm.playMethod()) === 'player cannot be null');
    await t.pm.play({ items: [book('b1')] });
    await turns();
    const source = t.pm.currentMediaSource(t.player), method = t.pm.playMethod(t.player);
    check(name + "the stand-in's, for the stand-in", !!source && source.Id === 'b1' && method === 'DirectPlay', { source: source && source.Id, method });
    check(name + "nothing, for Jellyfin's player, which holds nothing", t.pm.currentMediaSource(t.own) == null && t.pm.playMethod(t.own) == null);
    const one = setup(); // a player that is in no list
    const telling = { currentMediaSource: () => ({ Id: 'told' }), playMethod: () => 'Transcode', streamInfo: { mediaSource: { Id: 'data' }, playMethod: 'DirectPlay' } };
    check(name + 'a player that can tell is asked', (one.pm.currentMediaSource(telling) || {}).Id === 'told' && one.pm.playMethod(telling) === 'Transcode');
}

// ---- isPlaying with Jellyfin's player

// playbackmanager.js 984-992: the player given, or the current one; its own isPlaying() if any, else whether its
// currentSrc() is not null. htmlAudioPlayer/plugin.js (12.4) 406-408: currentSrc() is its _currentSrc, set as it plays
// (195, 208), null after onEndedInternal (htmlMediaHelper.js 342-361: a stop or an end); destroy (270-273) keeps it.
async function isPlayingWithJellyfinsPlayer() {
    const name = "isPlaying, Jellyfin's player: ";
    const t = beside();
    check(name + 'before any play, nothing plays', thrown(() => t.pm.isPlaying(t.own)) === null && t.pm.isPlaying(t.own) === false && t.pm.isPlaying() === false);
    await t.pm.play({ items: [song('s1')] });
    await turns();
    let answer = null;
    const error = thrown(() => { answer = t.pm.isPlaying(); });
    check(name + 'current and playing: true', !error && answer === true && typeof t.own.currentSrc() === 'string', { error, answer });
    await t.pm.stop();
    await turns();
    check(name + 'stopped: false', t.pm.isPlaying(t.own) === false && t.own.currentSrc() === null);
    await t.pm.play({ items: [song('s2')] });
    await turns();
    t.ended();
    await turns();
    check(name + 'ended: false', t.pm.isPlaying(t.own) === false);
    await t.pm.play({ items: [song('s3')] });
    await turns();
    t.own.destroy();
    check(name + 'destroyed: its source kept, so true', t.pm.isPlaying(t.own) === true);
    check(name + "a player's own isPlaying is asked", setup().pm.isPlaying({ isPlaying: () => 'its own', currentSrc: () => null }) === 'its own');
}

// ---- Jellyfin's player before its first play

// htmlAudioPlayer/plugin.js (12.4): its media element is made by its first play (createMediaElement, 106 and 275-300);
// until then pause() and unpause() do nothing and paused() is false (487-513: each only with an element).
async function neverPlayedPausesNothing() {
    const name = "Jellyfin's player before its first play: ";
    const t = beside();
    const heard = [];
    t.Events.on(t.own, 'pause', () => heard.push('pause'));
    t.Events.on(t.own, 'unpause', () => heard.push('unpause'));
    t.pm.pause(t.own);
    const afterPause = t.own.paused();
    await turns();
    check(name + 'pause does nothing, paused() false', afterPause === false && t.pm.paused(t.own) === false && !heard.length, { afterPause, heard });
    t.pm.unpause(t.own);
    t.pm.playPause(t.own);
    await turns();
    check(name + 'unpause and playPause do nothing either', t.own.paused() === false && !heard.length, heard);
}

// ---- Jellyfin's player destroyed when playback leaves it

// htmlAudioPlayer/plugin.js (12.4) 236-268: stop(destroyPlayer) pauses its element and runs onEndedInternal, then, with
// destroyPlayer, destroy (270-273: its element's events unbound). onPlaybackChanging (playbackmanager.js 3614-3631)
// stops it with false when the new item goes to it again, else with true; playbackManager's stop (4066-4077) calls
// stop(true, true).
async function leavingDestroysJellyfinsPlayer() {
    const name = "Jellyfin's player, playback moving on: ";
    const t = beside();
    const heard = [];
    t.Events.on(t.own, 'unpause', () => heard.push('unpause'));
    await t.pm.play({ items: [song('s1')] });
    await turns();
    await t.pm.play({ items: [song('s2')] });
    await turns();
    check(name + 'to its own next item: stopped, not destroyed', t.own.destroys === 0 && t.plays.join() === 's1,s2', { destroys: t.own.destroys, plays: t.plays });
    await t.pm.play({ items: [book('b1')] });
    await turns();
    check(name + "to the stand-in's book: destroyed", t.own.destroys === 1 && t.pm.getCurrentPlayer() === t.player, t.own.destroys);
    let n = heard.length;
    t.pm.unpause(t.own);
    await turns();
    check(name + "to the stand-in's book: its element's events unbound, an unpause heard by none", heard.length === n, heard.slice(n));
    await t.pm.play({ items: [song('s3')] });
    await turns();
    await t.pm.stop();
    await turns();
    n = heard.length;
    t.pm.unpause(t.own);
    await turns();
    check(name + "playbackManager's stop: destroyed, an unpause heard by none", heard.length === n, heard.slice(n));
}

// ---- a stop after destroy is reported

// htmlAudioPlayer/plugin.js (12.4) 236-243: stop() needs only its element and its _currentSrc, which destroy (270-273)
// keeps; so a stop after destroy runs onEndedInternal (htmlMediaHelper.js 342-361), which triggers 'stopped' on the
// player itself (Events.trigger, not an element event: destroy's unbinding doesn't touch it), heard by playbackManager
// (bindStopped, playbackmanager.js 3652-3657), then clears _currentSrc.
async function stopAfterDestroyIsReported() {
    const name = "Jellyfin's player destroyed, then stopped: ";
    const t = beside();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    t.own.destroy();
    const stops = t.pm.stops.length;
    await t.pm.stop();
    await turns();
    check(name + "the stop reported (a 'playbackstop' with nothing next), none current", t.pm.stops.length === stops + 1 && t.pm.stops[stops].player === t.own
        && t.pm.stops[stops].nextItem === null && t.pm.getCurrentPlayer() === null, { stops: t.pm.stops.length - stops, current: t.pm.getCurrentPlayer() });
    check(name + 'its source cleared', t.own.currentSrc() === null && t.pm.isPlaying(t.own) === false, t.own.currentSrc());
}

// ---- Jellyfin's player destroyed by a stop with nothing next

// playbackmanager.js 3583-3590: onPlaybackStopped destroys the player that stopped (destroyPlayer, 2454-2456) when no
// player takes a next item: after an end with nothing queued, and after playbackManager's stop (which also destroys it
// itself, htmlAudioPlayer/plugin.js 248-250: twice in all). An end with a next item of its own destroys nothing.
async function stopWithNothingNextDestroys() {
    const name = "Jellyfin's player, a stop with nothing next: ";
    const t = beside();
    const heard = [];
    t.Events.on(t.own, 'unpause', () => heard.push('unpause'));
    await t.pm.play({ items: [song('s1'), song('s2')] });
    await turns();
    t.ended();
    await turns();
    check(name + '(an end with a song next: not destroyed, the song plays)', t.own.destroys === 0 && t.plays.join() === 's1,s2', { destroys: t.own.destroys, plays: t.plays });
    t.ended();
    await turns();
    const n = heard.length;
    t.pm.unpause(t.own);
    await turns();
    check(name + "an end: destroyed, an unpause heard by none", t.own.destroys === 1 && heard.length === n, { destroys: t.own.destroys, heard: heard.slice(n) });
    await t.pm.play({ items: [song('s3')] });
    await turns();
    await t.pm.stop();
    await turns();
    check(name + "playbackManager's stop: destroyed twice", t.own.destroys === 3, t.own.destroys);
}

// ---- skips and speeds reach the player named

// Plugin TODOs all-bug-fake-jellyfin-speed-skips. fastForward and rewind (playbackmanager.js 3974-3995): the player
// given, or the current one; its own fastForward or rewind with the skip's length when it has one (userSettings.js
// 400-419: 30 s forward, 10 s back by default), else seekRelative(offset, player); given options.skips. seekRelative
// (1675-1683) reads the position of the player given, or the current one, and seeks it. setPlaybackRate and
// getPlaybackRate (4120-4135): the player given, or the current one when the argument is left out. Without a list and
// with one.
async function skipsAndSpeeds() {
    const name = 'skips and speeds: ';
    const seeker = p => Object.assign(p, {
        ms: 60000, rate: 1,
        currentTime(ms) {
            if (ms == null) {
                return p.ms;
            }
            p.ms = ms;
            return undefined;
        },
        seekable: () => true,
        getPlaybackRate: () => p.rate,
        setPlaybackRate(rate) { p.rate = rate; }
    });
    for (const [mode, page] of [['one player: ', setup], ['a list: ', beside]]) {
        const t = page({ skips: true });
        seeker(t.player);
        await t.pm.play({ items: [book('b1')] });
        await turns();
        t.player.ms = 60000;
        t.pm.fastForward();
        check(name + mode + 'fastForward with no player named: the current one, 30 s on (seekRelative)', t.player.ms === 90000, t.player.ms);
        t.pm.rewind(t.player);
        check(name + mode + 'rewind naming it: 10 s back', t.player.ms === 80000, t.player.ms);
        const asked = [];
        t.player.fastForward = ms => asked.push('fastForward ' + ms);
        t.player.rewind = ms => asked.push('rewind ' + ms);
        t.pm.fastForward();
        t.pm.rewind();
        check(name + mode + "a player's own fastForward and rewind, given the skip's length", asked.join() === 'fastForward 30000,rewind 10000' && t.player.ms === 80000, [asked, t.player.ms]);
        check(name + mode + 'fastForward with no player at all throws, as 12.4 reads player.fastForward',
            thrown(() => t.pm.fastForward(null)) !== null && thrown(() => t.pm.rewind(null)) !== null);
    }
    // Jellyfin's own player current (a song), the stand-in named
    const t = beside({ skips: true });
    seeker(t.player);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    await t.pm.play({ items: [song('s1')] });
    await turns();
    check(name + "(Jellyfin's player current, playing the song)", t.pm.getCurrentPlayer() === t.own, t.plays);
    t.pm.setPlaybackRate(1.5, t.player);
    check(name + 'setPlaybackRate naming the stand-in reaches it, not the current player', t.player.rate === 1.5, t.player.rate);
    check(name + 'getPlaybackRate naming the stand-in asks it', t.pm.getPlaybackRate(t.player) === 1.5, t.pm.getPlaybackRate(t.player));
    t.player.ms = 60000;
    check(name + "seekRelative naming the stand-in, stopped for the song, throws reading its stream (canPlayerSeek, 1693)",
        /null/.test(thrown(() => t.pm.seekRelative(100000000, t.player)) || '') && t.player.ms === 60000, t.player.ms);
    t.pm.fastForward();
    await turns();
    check(name + "a skip with Jellyfin's player current and none named: its song's, the stand-in left alone", t.own.currentTime() === 30000 && t.player.ms === 60000,
        [t.own.currentTime(), t.player.ms]);
}

// ---- a Book plays by its address

// Plugin TODOs all-bug-fake-jellyfin-book-path, with a list of players. playAfterBitrateDetect (playbackmanager.js
// 2660-2675): an item of MediaType 'Book' reached through playInternal (a queue's next entry) goes to its player's
// play() with createStreamInfoFromUrlItem's stream (161-170: its Url or Path, DirectPlay, the item itself), once the
// active player has stopped, with no device profile and no PlaybackInfo; a rejection is answered by stop(player) and the
// error's message (or ErrorDefault), with no start and nothing cancelled. A play() that starts with a Book is the
// player's own (playWithIntros 2343-2345, playOther 2289-2297): its play() given the options, items and all.
function listPage(options) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const Events = eventsOf(window);
    const audio = standIn(window, Events);
    audio.canPlayItem = () => true;
    const reader = Object.assign(standIn(window, Events), {
        name: 'Reader', id: 'reader', canPlayMediaType: type => type === 'Book', canPlayItem: () => true, plays: [], refuse: null,
        getDeviceProfile() { throw new Error("a reader's device profile is never asked for"); },
        play(o) {
            reader.plays.push(o);
            return reader.refuse ? window.Promise.reject(reader.refuse.with) : window.Promise.resolve();
        }
    });
    const pm = makePlaybackManager(window, null, Object.assign({ errorDelay: 0, players: [audio, reader] }, options));
    const heard = [];
    ['playbackstart', 'playbackcancelled'].forEach(name => Events.on(pm, name, (e, p) => heard.push(name + (p && p.name ? ' ' + p.name : ''))));
    return { window, Events, audio, reader, pm, heard };
}
const ebook = id => ({ Id: id, Name: 'Book ' + id, Type: 'Book', MediaType: 'Book', ServerId: 'srv1', Path: '/books/' + id + '.epub' });
async function aBookPlaysByItsAddress() {
    const name = 'a Book: ';
    let t = listPage();
    const r1 = ebook('r1');
    await t.pm.play({ items: [song('s1'), r1] });
    await turns();
    t.pm.nextTrack();
    await turns();
    const info = t.reader.plays[0] || {};
    check(name + "the queue's next Book goes to the reader's play(), with its address as the stream", t.reader.plays.length === 1
        && info.url === '/books/r1.epub' && info.playMethod === 'DirectPlay' && info.item === r1 && info.mediaType === 'Book'
        && info.textTracks.length === 0, info);
    check(name + 'no PlaybackInfo is asked for it', t.pm.playbackInfos.map(i => i.itemId).join() === 's1', t.pm.playbackInfos);
    check(name + 'once it plays: the reader current, started, the queue on it', t.pm.getCurrentPlayer() === t.reader
        && t.heard.join() === 'playbackstart Stand-in Audio Player,playbackstart Reader' && t.pm.getCurrentPlaylistIndex() === 1
        && t.reader.streamInfo === info, [t.heard, t.pm.getCurrentPlaylistIndex()]);
    t = listPage();
    t.reader.refuse = { with: 'ErrorReader' };
    await t.pm.play({ items: [song('s1'), ebook('r1')] });
    await turns();
    const stops = t.reader.stops;
    t.pm.nextTrack();
    await turns();
    check(name + "a reader's play that rejects: stop(reader) and its message; no start, nothing cancelled, no failed play",
        t.reader.stops === stops + 1 && t.pm.messages.join() === 'ErrorReader' && t.heard.join() === 'playbackstart Stand-in Audio Player'
        && t.pm.failedPlays.length === 0 && t.pm.stopCalls === 1, { stops: t.reader.stops, messages: t.pm.messages, heard: t.heard, failed: t.pm.failedPlays });
    t = listPage();
    t.reader.refuse = { with: undefined };
    await t.pm.play({ items: [song('s1'), ebook('r1')] });
    await turns();
    t.pm.nextTrack();
    await turns();
    check(name + 'one that rejects with nothing: ErrorDefault', t.pm.messages.join() === 'ErrorDefault', t.pm.messages);
    t = listPage();
    const r2 = ebook('r2');
    await t.pm.play({ items: [r2, song('s1')], startPositionTicks: 5 });
    await turns();
    const own = t.reader.plays[0] || {};
    check(name + "a play() that starts with a Book is the reader's own: its play() given the options and the items", t.reader.plays.length === 1
        && own.items && own.items[0] === r2 && own.startPositionTicks === 5 && !own.url, own);
    check(name + 'and the manager does nothing else: no PlaybackInfo, no start, no current player, no queue', t.pm.playbackInfos.length === 0
        && t.heard.length === 0 && t.pm.getCurrentPlayer() == null && t.pm.getCurrentPlaylistIndex() === -1, [t.heard, t.pm.getCurrentPlaylistIndex()]);
    // play() normalizes the options first (2116, 657-659: fullscreen unless false given); playOther reads the start
    // index as given, where playWithIntros took the first item for a bad one (2331-2335): no item, getPlayer's TypeError
    check(name + "the reader's options are normalized: fullscreen", own.fullscreen === true, own.fullscreen);
    // play() adjusts the start index for additional parts first (2147-2155): past the items it reads none (a
    // TypeError); a negative one becomes 0
    const bad = await t.pm.play({ items: [ebook('r3')], startIndex: 5 }).then(() => 'resolved', e => e.name);
    check(name + 'a start index past the items: the play rejects with a TypeError, the reader not asked', bad === 'TypeError' && t.reader.plays.length === 1, [bad, t.reader.plays.length]);
    const r4 = ebook('r4');
    await t.pm.play({ items: [r4], startIndex: -1 });
    check(name + "a negative start index: 0, the reader's play() given the first item", t.reader.plays.length === 2
        && t.reader.plays[1].startIndex === 0 && t.reader.plays[1].items[0] === r4, (t.reader.plays[1] || {}).startIndex);
    const past = await t.pm.play({ items: [song('s9')], startIndex: 3 }).then(() => 'resolved', e => e.name);
    check(name + 'any play with a start index past the items rejects with a TypeError, before anything plays', past === 'TypeError'
        && t.pm.playbackInfos.length === 0, past);
    // ...once the items are fetched (2141-2155): a play by ids, after the items' wait (the fetch, 2134-2141)
    t.pm.hold('items');
    let settledAs = null;
    t.pm.play({ ids: ['r4'], serverId: 'srv1', startIndex: 3 }).then(() => { settledAs = 'resolved'; }, e => { settledAs = e.name; });
    await turns();
    const whileHeld = settledAs;
    t.pm.unhold('items');
    t.pm.release('items');
    await turns();
    check(name + "a start index past the items: the play waits for the items, then rejects", whileHeld === null && settledAs === 'TypeError', [whileHeld, settledAs]);
    // ...and the server leaves out an id it can't find (getItemsForPlayback, 134-158): the list has no hole
    const u = listPage({ library: { a1: song('a1'), a2: song('a2') } });
    await u.pm.play({ ids: ['gone', 'a1', 'a2'], serverId: 'srv1', startIndex: 1 });
    await turns();
    check(name + 'a play by ids with one the library lacks: the others, from the start index', u.pm.playbackInfos.map(i => i.itemId).join() === 'a2'
        && u.pm.getCurrentPlaylistIndex() === 1, [u.pm.playbackInfos.map(i => i.itemId), u.pm.getCurrentPlaylistIndex()]);
}

// ---- a picked version: the player is given a copy of the item

// getItemOfMediaSource (playbackmanager.js 2988-3008, called at 2758): when the media source has alternate versions
// (3019-3021: a mediaSourceId other than the item's given) and its Id differs from the item's, the stream's item is a
// copy, with the version item's Chapters and Trickplay (the version item fetched for playback at 2680, here
// options.library's, else one with that Id alone). Otherwise the item itself.
async function aPickedVersionIsACopy() {
    const name = 'a picked version: ';
    const t = setup({ library: { b1v2: { Id: 'b1v2', Chapters: [{ Name: 'Two', StartPositionTicks: 0 }], Trickplay: { b1v2: {} } } } });
    const plays = [];
    const play = t.player.play;
    t.player.play = streamInfo => { plays.push(streamInfo); return play(streamInfo); };
    const b1 = Object.assign(book('b1'), { Chapters: [{ Name: 'One', StartPositionTicks: 0 }], Trickplay: { b1: {} } });
    await t.pm.play({ items: [b1], mediaSourceId: 'b1v2' });
    await turns();
    const copy = (plays[0] || {}).item || {};
    check(name + "the player's item is a copy, with the version's chapters and both trickplays", plays.length === 1 && copy !== b1
        && copy.Id === 'b1' && copy.Chapters[0].Name === 'Two' && Object.keys(copy.Trickplay).join() === 'b1,b1v2', copy);
    check(name + 'its media source is the version, with alternate versions', plays[0].mediaSource.Id === 'b1v2'
        && plays[0].mediaSource.hasAlternateVersions === true && /mediaSourceId=b1v2/.test(plays[0].url), plays[0].mediaSource);
    await t.pm.play({ items: [book('b3')], mediaSourceId: 'b3v2' });
    await turns();
    check(name + 'a version not in the library: a copy all the same (Chapters undefined)', plays[1].item.Id === 'b3' && plays[1].item.Chapters === undefined
        && plays[1].mediaSource.Id === 'b3v2', plays[1].item);
    const b2 = book('b2');
    await t.pm.play({ items: [b2] });
    await turns();
    check(name + 'no version picked: the item itself', plays[2].item === b2 && plays[2].mediaSource.Id === 'b2' && !plays[2].mediaSource.hasAlternateVersions);
}

// ---- a play's aspectRatio, carried to the player

// The one option jellyfin-web hands through to the player as given (truncatePlayOptions 663, 2761): a play's own streams
// have it, its item's again when the queue comes back to it, and a change of stream's doesn't (1764 sets fullscreen alone).
async function aspectRatioReachesThePlayer() {
    const name = "a play's aspectRatio: ";
    const t = setup();
    const given = () => t.pm.streamInfos.map(i => i.item.Id + ' ' + i.aspectRatio).join();
    let next = null;
    t.Events.on(t.pm, 'playbackstop', (e, info) => { next = info.nextItem; });
    await t.pm.play({ items: [book('b1'), book('b2')], aspectRatio: 'mine-1' });
    await turns();
    check(name + 'the stream of the item it starts with has it', given() === 'b1 mine-1', given());
    t.pm.nextTrack();
    await turns();
    t.pm.previousTrack();
    await turns();
    check(name + 'the next item has none; back to the first, it has it again', given() === 'b1 mine-1,b2 undefined,b1 mine-1', given());
    check(name + 'a stop that names the item names its playOptions', next && next.Id === 'b1' && next.playOptions.aspectRatio === 'mine-1', next);
    t.player.seekable = () => false;
    t.pm.seek(600000000);
    await turns();
    check(name + 'a change of stream has none', given() === 'b1 mine-1,b2 undefined,b1 mine-1,b1 undefined', given());
}

// ---- whether a player that stops goes on to the next item: _playNextAfterEnded

// playbackManager's own field (729): set as an item starts (3384), cleared before the stop of any pick (2645, 3814) and
// by a Stop (4070), read as a player's 'stopped' comes (3550). So a script that clears it, then stops the player itself,
// has the queue end there.
async function aStopThatGoesNowhere() {
    const name = '_playNextAfterEnded: ';
    const t = beside();
    await t.pm.play({ items: [song('s1'), song('s2')] });
    await turns();
    const started = t.pm._playNextAfterEnded;
    t.pm._playNextAfterEnded = false;
    t.own.stop(false);
    await turns();
    const stop = t.pm.stops[t.pm.stops.length - 1];
    check(name + 'cleared by the page, a stop of the player ends the queue', started === true && stop.nextItem === null
        && t.pm.playlist.length === 0 && t.pm.getCurrentPlayer() === null, { started, next: stop.nextItem, queue: t.pm.playlist.length });
    await t.pm.play({ items: [song('s1'), song('s2')] });
    await turns();
    const again = t.pm._playNextAfterEnded;
    t.own.stop(false);
    await turns();
    const next = t.pm.stops[t.pm.stops.length - 1].nextItem;
    check(name + 'set again as an item starts: the same stop goes on to the next item', again === true && next && next.Id === 's2', { again, next });
}

// ---- the items' wait: only where 12.4 asks the server before the start

// play() (playbackmanager.js 2115-2160) fetches only a play's ids. Of items given, it asks for more only for some:
// translateItemsForPlayback (1824-1986), getAdditionalParts (2301-2326) and getIntros (265-279). Any other play goes on
// at once: with 'items' held, it reaches 'precheck'.
async function theItemsWait() {
    const movie = more => Object.assign({ Id: 'm1', Name: 'Movie', Type: 'Movie', MediaType: 'Video', ServerId: 'srv1' }, more);
    const episode = (id, more) => Object.assign(movie({ Id: id, Type: 'Episode', SeriesId: 'sr1' }), more);
    const from = 600000000; // a start past the beginning asks for no intros
    const cases = [
        ['a book given', { items: [book('b1')] }, false],
        ['two songs given', { items: [song('s1'), song('s2')] }, false],
        ['no items given (nothing to play)', { items: [] }, false],
        ['ids', { ids: ['b1'] }, true],
        ['a playlist given', { items: [{ Id: 'p1', Type: 'Playlist', MediaType: 'Audio', IsFolder: true, ServerId: 'srv1' }] }, true],
        ['a folder given', { items: [{ Id: 'f1', Type: 'Folder', IsFolder: true, ServerId: 'srv1' }] }, true],
        ['a photo given', { items: [{ Id: 'ph1', Type: 'Photo', MediaType: 'Photo', ServerId: 'srv1' }] }, true],
        ['a lone episode, not from its start', { items: [episode('e1')], startPositionTicks: from }, true],
        ['two episodes, not from their start', { items: [episode('e1'), episode('e2')], startPositionTicks: from }, false],
        ['a lone episode of no series, not from its start', { items: [episode('e1', { SeriesId: undefined })], startPositionTicks: from }, false],
        ['a movie from its start (its intros)', { items: [movie()] }, true],
        ['a movie not from its start', { items: [movie()], startPositionTicks: from }, false],
        ['a movie from its start, not full screen', { items: [movie()], fullscreen: false }, false],
        ['a channel', { items: [movie({ Type: 'TvChannel' })] }, false],
        ['a movie of two parts, not from its start', { items: [movie({ PartCount: 2 })], startPositionTicks: from }, true]
    ];
    for (const [what, o, waits] of cases) {
        const t = setup({ hold: ['items', 'precheck'], library: { b1: book('b1') } });
        t.pm.play(o).catch(() => {}); // a play of nothing rejects
        await turns();
        const at = [t.pm.held('items'), t.pm.held('precheck')];
        check(`the items' wait, ${what}: ${waits ? 'the play waits for the server' : 'the play goes on at once'}`,
            at.join() === (waits ? '1,0' : `0,${o.items.length ? 1 : 0}`), at);
    }
}

// ---- another device made current: what plays here goes on there

// remotecontrolautoplay.js (5-46): on a 'playerchange' from a local player to a remote one, the local one stopped and
// the queue's ids played on the new one, from the item and the place it was at.
async function playbackMovesToTheRemotePlayer() {
    const name = 'another device made current: ';
    for (const by of ['setActivePlayer', 'trySetActivePlayer']) {
        const t = setup(), remote = remoteOf(t);
        await t.pm.play({ items: [book('b1'), book('b2')], startIndex: 1 });
        await turns();
        t.player.currentTime = () => 90000;
        t.pm[by](remote, target);
        await turns();
        const o = remote.asked[0] || {};
        check(`${name}${by}, a book playing here: it is stopped, and that device asked to play the queue from the book and its place`,
            t.player.stops === 1 && t.pm.stops.length === 1 && remote.asked.length === 1 && o.ids.join() === 'b1,b2' && o.startIndex === 1
            && o.startPositionTicks === 900000000 && o.serverId === 'srv1' && t.pm.getCurrentPlayer() === remote, { stops: t.player.stops, o });
    }
    {
        const t = setup(), remote = remoteOf(t);
        t.pm.setActivePlayer(remote, target);
        await turns();
        const fromNone = remote.asked.length;
        t.pm.setActivePlayer(t.player);
        t.pm.setActivePlayer(remote, target);
        await turns();
        check(name + 'no player current before, or one with nothing loaded: nothing stopped, nothing played', fromNone === 0 && remote.asked.length === 0
            && t.player.stops === 0, { fromNone, asked: remote.asked.length, stops: t.player.stops });
    }
    {
        // the fake knows the state of the one attached only: what that one plays isn't the other's to give
        const t = setup(), remote = remoteOf(t), stops = [];
        await t.pm.play({ items: [book('b1')] });
        await turns();
        t.pm.setActivePlayer({ name: 'Another', id: 'another', isLocalPlayer: true, stop: () => { stops.push('stop'); return t.window.Promise.resolve(); } });
        t.pm.setActivePlayer(remote, target);
        await turns();
        const none = makePlaybackManager(t.window, null, { errorDelay: 0 });
        none.setActivePlayer({ name: 'Another', id: 'another', isLocalPlayer: true });
        check(name + 'from another local player than the one attached: nothing moves, nor with none attached', !stops.length && !remote.asked.length
            && t.player.stops === 0 && thrown(() => none.setActivePlayer(remote, target)) === null, { stops, asked: remote.asked });
    }
    {
        const t = setup(), first = remoteOf(t), second = Object.assign(remoteOf(t), { id: 'remote2' });
        t.pm.setActivePlayer(first, target);
        t.pm.setActivePlayer(second, { id: 'sessC', deviceName: 'C', supportedCommands: [] });
        await turns();
        check(name + 'from another remote player: nothing moves', !first.asked.length && !second.asked.length);
    }
    {
        const t = setup(), remote = remoteOf(t);
        delete remote.play;
        await t.pm.play({ items: [book('b1')] });
        await turns();
        t.pm.setActivePlayer(remote, target);
        await turns();
        check(name + 'a remote stand-in without play(): the book stopped', t.player.stops === 1 && t.pm.getCurrentPlayer() === remote, t.player.stops);
    }
    {
        const t = beside(), remote = remoteOf(t);
        t.pm.attach(remote);
        await t.pm.play({ items: [song('s1')] });
        await turns();
        t.pm.setActivePlayer(remote, target);
        await turns();
        check(name + "a song in Jellyfin's own player: stopped, and played there", t.own.currentSrc() === null && remote.asked.length === 1
            && remote.asked[0].ids.join() === 's1' && remote.asked[0].startPositionTicks === 0, remote.asked);
    }
}

// ---- what a player tells itself, in its state and its reports

// playbackmanager.js 734-784 (currentItem, currentMediaSource, playMethod, playSessionId: a player's own answer first),
// which getPlayerState reads (2181-2223). DogEar's player gives a session id for a file played directly.
async function thePlayersOwnAnswers() {
    for (const [how, make] of [['the one player', setup], ['in a list', beside]]) {
        const name = `a player's own answers, ${how}: `;
        const t = make();
        await t.pm.play({ items: [book('b1')] });
        await turns();
        const without = t.pm.getPlayerState(t.player).PlayState;
        t.player.playSessionId = () => 'its own';
        t.player.playMethod = () => 'Transcode';
        t.player.currentItem = () => Object.assign(book('b1'), { Name: 'told' });
        t.player.currentMediaSource = () => ({ Id: 'told', RunTimeTicks: 1 });
        const state = t.pm.getPlayerState(t.player);
        t.Events.trigger(t.player, 'pause');
        const last = t.pm.reports[t.pm.reports.length - 1];
        check(name + "without any, its stream's", without.PlaySessionId === '' && without.PlayMethod === 'DirectPlay' && without.MediaSourceId === 'b1', without);
        check(name + 'its session id, in the state and in a report', state.PlayState.PlaySessionId === 'its own' && last.event === 'pause'
            && last.PlaySessionId === 'its own', { state: state.PlayState, last });
        check(name + 'its play method, item and media source', state.PlayState.PlayMethod === 'Transcode' && state.NowPlayingItem.Name === 'told'
            && state.PlayState.MediaSourceId === 'told', state);
    }
}

// onPlaybackStarted (3388) gives the state the item and the media source that start: they win over the player's own
// (2192-2193).
async function aStartsReport() {
    for (const [how, make] of [['the one player', setup], ['in a list', beside]]) {
        const t = make();
        t.player.currentItem = () => null;
        t.player.currentMediaSource = () => null;
        await t.pm.play({ items: [book('b1')] });
        await turns();
        const start = t.pm.reports.find(r => r.kind === 'start') || {};
        check(`a start's report, ${how}: of the item that starts, whatever the player says it holds`, start.ItemId === 'b1' && start.MediaSourceId === 'b1', start);
    }
}

// ---- a change of stream asks the server to stop the old conversion

// changeStreamToUrl (1785-1800): stopActiveEncodings on the client of the item's server (1735), before the new source,
// which waits for it, and again once the source is set, which nothing waits for.
async function theOldConversionStopped() {
    const name = "a change of stream's stopActiveEncodings: ";
    // A transcoded book in a player that can't seek by itself. calls: the requests and the plays, in order.
    const playing = async options => {
        const t = setup(Object.assign({ answer: () => 'Transcode' }, options));
        t.player.seekable = () => false;
        await t.pm.play({ items: [book('b1')] });
        await turns();
        t.calls = [];
        const { play } = t.player;
        t.player.play = info => { t.calls.push('play'); return play(info); };
        return t;
    };
    const proto = t => Object.getPrototypeOf(t.window.ApiClient);
    const wrap = (t, answer) => {
        const { stopActiveEncodings } = proto(t);
        proto(t).stopActiveEncodings = function (id) {
            t.calls.push(`${this.serverId()} ${id}`);
            return answer ? answer(id) : stopActiveEncodings.call(this, id);
        };
    };
    const seek = async t => { t.pm.seek(1200000000); await turns(); };
    {
        const t = await playing({ hold: ['stopEncoding'] });
        wrap(t);
        await seek(t);
        const waiting = [t.calls.join(), t.pm.held('stopEncoding'), t.pm.encodingStops.join()];
        t.pm.release('stopEncoding');
        await turns();
        check(name + 'asked before the new source, which waits for its answer', waiting.join('|') === 'srv1 ps1|1|ps1', waiting);
        check(name + 'and once it is set, held at no gate, of a wrapper on the prototype too', t.calls.join() === 'srv1 ps1,play,srv1 ps1'
            && t.pm.held('stopEncoding') === 0 && t.pm.encodingStops.join() === 'ps1,ps1', { calls: t.calls, stops: t.pm.encodingStops });
    }
    {
        const t = await playing({ hold: ['stopEncoding'] });
        wrap(t, () => Promise.resolve());
        await seek(t);
        check(name + 'answered by a wrapper: the change goes on, and nothing reaches the server', t.calls.join() === 'srv1 ps1,play,srv1 ps1'
            && t.pm.encodingStops.length === 0, { calls: t.calls, stops: t.pm.encodingStops });
    }
    {
        const t = await playing();
        wrap(t, () => Promise.reject(new Error('refused')));
        await seek(t);
        check(name + 'failed: the change is never made', t.calls.join() === 'srv1 ps1' && t.player.isChangingStream === true
            && t.pm.failedChanges.map(f => f.error).join() === 'refused', { calls: t.calls, failed: t.pm.failedChanges });
    }
    {
        const t = await playing();
        let asked = 0;
        wrap(t, () => (asked++ ? Promise.reject(new Error('refused')) : Promise.resolve()));
        await seek(t);
        check(name + 'only the second failed: the change made', t.calls.join() === 'srv1 ps1,play,srv1 ps1' && t.player.isChangingStream === false, t.calls);
    }
    {
        const t = await playing({ hold: ['stopEncoding'] });
        const { stopActiveEncodings } = proto(t);
        proto(t).stopActiveEncodings = function (id) { return Promise.resolve().then(() => stopActiveEncodings.call(this, id)); };
        await seek(t);
        const first = t.pm.held('stopEncoding');
        t.pm.release('stopEncoding');
        await turns();
        check(name + 'passed on late by a wrapper: the first held, the second not', first === 1 && t.pm.held('stopEncoding') === 0
            && t.pm.encodingStops.join() === 'ps1,ps1', { first, second: t.pm.held('stopEncoding') });
    }
    {
        // the first answered by a wrapper: nothing of it is left for a request that comes later
        const t = await playing({ hold: ['stopEncoding'] });
        let asked = 0;
        const { stopActiveEncodings } = proto(t);
        proto(t).stopActiveEncodings = function (id) { return asked++ ? stopActiveEncodings.call(this, id) : Promise.resolve(); };
        await seek(t);
        check(name + 'the first answered by a wrapper: the second not held', t.pm.held('stopEncoding') === 0 && t.pm.encodingStops.join() === 'ps1', t.pm.encodingStops);
    }
    {
        // a bug of the player's: the suite hears of it (tools/checks.js counts an unhandled rejection as a failure)
        const t = await playing();
        t.player.play = () => { throw new TypeError('player bug'); };
        const heard = process.listeners('unhandledRejection'), unheard = [];
        process.removeAllListeners('unhandledRejection');
        process.on('unhandledRejection', e => unheard.push(e.message));
        await seek(t);
        process.removeAllListeners('unhandledRejection');
        heard.forEach(fn => process.on('unhandledRejection', fn));
        check(name + "a player's play() that throws isn't taken for a failed request", unheard.join() === 'player bug' && !t.pm.failedChanges.length,
            { unheard, failed: t.pm.failedChanges });
    }
    {
        const t = setup({ answer: () => 'DirectPlay' });
        t.player.seekable = () => false;
        await t.pm.play({ items: [book('b1')] });
        await turns();
        await seek(t);
        const none = t.pm.encodingStops.length;
        t.player.playSessionId = () => 'its own';
        await seek(t);
        check(name + 'none for a direct play, unless the player names a session', none === 0 && t.pm.encodingStops.join() === 'its own,its own', t.pm.encodingStops);
    }
    {
        const t = await playing();
        wrap(t);
        await t.pm.play({ items: [Object.assign(book('b2'), { ServerId: 'srv2' })] });
        await turns();
        t.calls.length = 0;
        await seek(t);
        const deps = makeDeps(t.window, t.pm), { ServerConnections } = deps;
        check(name + "asked of the item's server", t.calls.join() === 'srv2 ps2,play,srv2 ps2', t.calls);
        check(name + "the client is ServerConnections'", ServerConnections.getApiClient('srv1') === t.window.ApiClient
            && ServerConnections.currentApiClient() === t.window.ApiClient && ServerConnections.getApiClient(book('b1')) === t.window.ApiClient
            && ServerConnections.getApiClient('srv2') !== t.window.ApiClient && thrown(() => ServerConnections.getApiClient()) === 'item or serverId cannot be null');
    }
    {
        const { window } = new JSDOM('', { url: 'http://srv/web/index.html' });
        const own = window.ApiClient = {};
        const { ServerConnections } = makeDeps(window, null);
        check(name + "a suite's own window.ApiClient stays", window.ApiClient === own && ServerConnections.getApiClient('srv1') !== own);
    }
}

// ---- the run

const SECTIONS = [currentItemOfThePlayerGiven, changingReadsTheCurrentItem, stopRemovesOnlyTheCurrentPlayer, jellyfinPlayerPauses,
    pauseReachesThePlayerGiven, rejectionDestroysTheCurrentPlayer, noPlayerCancelsPlayback, emptySrcLoadsNothing,
    failingPlayGivesUp, hlsTranscodeUrl, aPlayWhoseSourceFails, jellyfinPlayerPausedWhenOver, destroyedReportsNoEnd, playWithARemotePlayer,
    changingReadsTheStateFirst, mediaSourceOfThePlayerGiven, isPlayingWithJellyfinsPlayer, neverPlayedPausesNothing,
    leavingDestroysJellyfinsPlayer, stopAfterDestroyIsReported, stopWithNothingNextDestroys,
    skipsAndSpeeds, aBookPlaysByItsAddress, aPickedVersionIsACopy, aspectRatioReachesThePlayer, aStopThatGoesNowhere,
    theItemsWait, playbackMovesToTheRemotePlayer,
    thePlayersOwnAnswers, aStartsReport, theOldConversionStopped];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
