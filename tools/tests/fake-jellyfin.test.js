'use strict';
// tools/fake-jellyfin.js's playbackManager as it behaves today, pinned: each section plays one scenario and compares
// what happened, in order, with the lines written here. The lines are what a run gave, read through before they were
// written down: they say what the fake does, not what jellyfin-web does (tools/tests/fake-jellyfin-differences.test.js
// holds the fake against 12.4). A change to the fake that is meant to keep its behaviour leaves every line as it is.
// One that is meant to change it changes the lines it means to, in the same commit: a failed check prints the whole
// trace it got, ready to compare and copy.
// The player here is a small stand-in that keeps its own state and uses no media element, so a change to the fake's
// media element moves nothing in this file.
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin.test.js
// FAKE_JELLYFIN=<file>: another copy of the fake (an older one, to see what a change moved).
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, the items, the stand-in player, the trace, setup, pinned)
//   One player (the second argument):
//     a play; stop(); a queue of two played through; a play over a playing item; a seek the player does itself; a seek
//     that changes the stream; a play that fails; an item the player does not take; a next item the player does not
//     take; the public methods with no current player; the waits of a play; a player attached later
//   The stand-ins (options.jellyfinPlayer, options.videoPlayer):
//     Jellyfin's own player; the Android app's video player
//   the run
// First, before jsdom: the run's timers on the virtual clock (tools/virtual-clock.js), as in the suites that use the fake.
const virtualClock = require('../virtual-clock');
const path = require('path');
const { JSDOM } = require('jsdom');
const { checks } = require('../checks');
const { makePlaybackManager, eventsOf } = require(process.env.FAKE_JELLYFIN ? path.resolve(process.env.FAKE_JELLYFIN) : '../fake-jellyfin');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });

// ---- shared helpers

// Lets the fake's server round trips and queued events run: each turn is one setTimeout(0).
const turns = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Items: a book direct-plays under PROFILE (m4b), a FLAC book is transcoded to mp3 over http, a video is no audio.
const book = (id, more) => Object.assign({ Id: id, Name: 'Book ' + id, Type: 'AudioBook', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'm4b', AudioCodec: 'aac' }, more);
const flac = (id, more) => book(id, Object.assign({ Container: 'flac', AudioCodec: 'flac' }, more));
const video = id => ({ Id: id, Name: 'Video ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' });
const PROFILE = {
    DirectPlayProfiles: [{ Type: 'Audio', Container: 'm4b,mp3', AudioCodec: 'aac,mp3' }],
    TranscodingProfiles: [{ Type: 'Audio', Context: 'Streaming', Container: 'mp3', AudioCodec: 'mp3', Protocol: 'http' }]
};

// A player as playbackManager sees one, with its own state and no media element: a position in milliseconds (as an
// HTML player's currentTime()), a source while it holds one, and 'stopped' when a stop or an end takes the source away
// (an HTML player's onEndedInternal). It takes Audio items, but for one marked notMine. Every call that matters goes
// into the trace under its tag. Switches a test sets: failing (a function of the stream info: its play rejects),
// canSeek (false: playbackManager has to change the stream to seek).
function standIn(window, Events, log, tag) {
    const p = {
        name: 'Pin Player', id: 'pinplayer', ms: 0, length: 600, volume: 100, muted: false, isPaused: false, rate: 1, src: null,
        failing: null, canSeek: true, playedAt: [],
        canPlayMediaType: type => type === 'Audio',
        canPlayItem: item => !item.notMine,
        getDeviceProfile(item, options) {
            log(`${tag} getDeviceProfile ${item.Id}${options && options.isRetry ? ' (a retry)' : ''}`);
            return window.Promise.resolve(PROFILE);
        },
        play(streamInfo) {
            p.playedAt.push(Date.now());
            log(`${tag} play ${streamInfo.item.Id} ${streamInfo.playMethod} from ${streamInfo.playerStartPositionTicks || 0}`);
            if (p.failing && p.failing(streamInfo)) {
                return window.Promise.reject(new Error('the stand-in cannot play it'));
            }
            p.src = streamInfo.url;
            p.isPaused = false;
            // a transcode starts at its own zero (the offset is playbackManager's to add)
            p.ms = ((streamInfo.playerStartPositionTicks || 0) - (streamInfo.transcodingOffsetTicks || 0)) / 10000;
            return window.Promise.resolve();
        },
        stop(destroyPlayer) {
            log(`${tag} stop(${destroyPlayer})`);
            p.unload();
            if (destroyPlayer) {
                p.destroy();
            }
            return window.Promise.resolve();
        },
        // The item's end, and a stop's: the source gone, 'stopped' to whoever listens. Nothing without a source.
        unload() {
            if (p.src) {
                p.src = null;
                Events.trigger(p, 'stopped');
            }
        },
        destroy() { log(`${tag} destroy`); },
        currentSrc: () => p.src,
        currentTime(ms) {
            if (ms == null) {
                return p.ms;
            }
            log(`${tag} currentTime(${ms})`);
            p.ms = ms;
            return undefined;
        },
        duration: () => p.length * 1000,
        seekable: () => p.canSeek,
        getVolume: () => p.volume,
        setVolume(v) { p.volume = v; Events.trigger(p, 'volumechange'); },
        isMuted: () => p.muted,
        setMute(m) { p.muted = m; Events.trigger(p, 'volumechange'); },
        paused: () => p.isPaused,
        pause() { p.isPaused = true; Events.trigger(p, 'pause'); },
        unpause() { p.isPaused = false; Events.trigger(p, 'unpause'); },
        getPlaybackRate: () => p.rate,
        setPlaybackRate(rate) { p.rate = rate; },
        getSupportedPlaybackRates: () => [{ id: 0.5 }, { id: 1 }, { id: 1.5 }],
        getBufferedRanges: () => []
    };
    return p;
}

// The trace: playbackManager's events, its reports to the server and its messages, in the order they come, beside the
// players' own lines. A player is named by its tag (pin, or its name), an item by its id, a queue entry as id@index.
function traced(pm, Events, log, tags) {
    const who = p => (p ? tags.get(p) || p.name || 'a player' : 'none');
    const next = n => (n ? (n.item ? `${n.item.Id}@${n.index}` : n.Id) : 'nothing');
    const now = state => (state && state.NowPlayingItem ? state.NowPlayingItem.Id : 'nothing');
    Events.on(pm, 'playbackstart', (e, p, state) => log(`pm playbackstart: ${who(p)}, ${now(state)}`));
    Events.on(pm, 'playbackstop', (e, info) => log(`pm playbackstop: ${who(info.player)}, ${now(info.state)}, next ${next(info.nextItem)}`));
    Events.on(pm, 'playerchange', (e, p, target, previous) => log(`pm playerchange: ${who(p)}, was ${who(previous)}`));
    Events.on(pm, 'playbackerror', (e, type) => log(`pm playbackerror: ${type}`));
    Events.on(pm, 'playbackcancelled', () => log('pm playbackcancelled'));
    // Its records are arrays it pushes to: the push is the moment
    const record = (list, line) => {
        const push = list.push.bind(list);
        list.push = entry => { log(line(entry)); return push(entry); };
    };
    record(pm.reports, r => `report ${r.kind}: ${r.ItemId} at ${r.PositionTicks}${r.IsPaused ? ', paused' : ''}${r.event ? ', on ' + r.event : ''}${r.via ? ', ' + r.via : ''}`);
    record(pm.messages, m => `message ${m}`);
    record(pm.nativeSeeks, ticks => `pm asks the player to seek to ${ticks}`);
    record(pm.changes, c => `pm changes the stream at ${c.ticks}${Object.keys(c.params).length ? ' ' + JSON.stringify(c.params) : ''}`);
    record(pm.failedPlays, f => `a play fails inside playInternal: ${f.itemId}`);
    record(pm.videoPlays, id => `the video player plays ${id}`);
    record(pm.jellyfinPlays, id => `Jellyfin's player plays ${id}`);
}

// A page with the fake's playbackManager and the stand-in as its one player (attach false: made without it).
function setup(options, attach) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const Events = eventsOf(window);
    const trace = [];
    const log = line => trace.push(line);
    const player = standIn(window, Events, log, 'pin');
    Events.on(player, 'playbackstart', (e, state) => log(`pin playbackstart: ${state.NowPlayingItem.Id}`));
    Events.on(player, 'playbackstop', (e, state) => log(`pin playbackstop: ${state.NowPlayingItem ? state.NowPlayingItem.Id : 'nothing'}`));
    const pm = makePlaybackManager(window, attach === false ? null : player, Object.assign({ errorDelay: 0 }, options));
    const tags = new Map([[player, 'pin']]);
    if (pm.jellyfinPlayer) {
        tags.set(pm.jellyfinPlayer, "Jellyfin's");
    }
    traced(pm, Events, log, tags);
    // What has happened since the last call, and the state it left: the current player and the queue.
    const since = () => {
        const lines = trace.splice(0);
        lines.push(`(current: ${pm.getCurrentPlayer() ? tags.get(pm.getCurrentPlayer()) : 'none'}; queue: ${pm.playlist.map(i => i.Id).join() || 'empty'} at ${pm.index})`);
        return lines;
    };
    return { window, Events, player, pm, log, since };
}

// One check: the lines a scenario gave are the lines written here. A failure prints what it gave.
function pinned(name, got, expected) {
    check(name, JSON.stringify(got) === JSON.stringify(expected), got);
}

// ---- a play

async function aPlay() {
    const t = setup();
    await t.pm.play({ items: [book('b1')] });
    await turns();
    pinned('a play', t.since(), [
        'pin getDeviceProfile b1',
        'pin play b1 DirectPlay from 0',
        'pm playerchange: pin, was none',
        'report start: b1 at 0',
        'pin playbackstart: b1',
        'pm playbackstart: pin, b1',
        '(current: pin; queue: b1 at 0)'
    ]);
    const info = t.pm.streamInfos[0] || {};
    pinned('a play: its stream', [info.url, info.mimeType, info.playMethod, String(info.playSessionId), String(info.fullscreen)], [
        'http://srv/Audio/b1/stream.m4b?Static=true&mediaSourceId=b1&deviceId=dev1&ApiKey=token&Tag=etagb1',
        'audio/m4b',
        'DirectPlay',
        '',
        'true'
    ]);
    t.player.ms = 5000;
    t.player.pause();
    t.player.unpause();
    t.Events.trigger(t.player, 'timeupdate');
    t.player.setVolume(50);
    t.pm.progress();
    pinned("a play: the player's pause, unpause, timeupdate and volumechange, and the progress timer's tick", t.since(), [
        'report progress: b1 at 50000000, paused, on pause',
        'report progress: b1 at 50000000, on unpause',
        'report progress: b1 at 50000000, on timeupdate',
        'report progress: b1 at 50000000, on volumechange',
        'report progress: b1 at 50000000, on timeupdate',
        '(current: pin; queue: b1 at 0)'
    ]);
    const state = t.pm.getPlayerState();
    pinned("a play: the player's state", [JSON.stringify(state.PlayState), JSON.stringify(Object.keys(state).sort()), state.NowPlayingItem.Id + ' ' + state.NowPlayingItem.RunTimeTicks, state.MediaSource.Id], [
        '{"VolumeLevel":50,"IsMuted":false,"IsPaused":false,"PositionTicks":50000000,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":"DirectPlay","PlaySessionId":"","MediaSourceId":"b1","CanSeek":true}',
        '["MediaSource","NowPlayingItem","PlayState"]',
        'b1 6000000000',
        'b1'
    ]);
}

// ---- stop()

async function aStop() {
    const t = setup();
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.since();
    t.player.ms = 7000;
    await t.pm.stop();
    await turns();
    pinned('stop(), with an item still in the queue', t.since(), [
        'pin stop(true)',
        'report stopped: b1 at 70000000, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next nothing',
        'pin destroy',
        'pm playerchange: none, was pin',
        'pin destroy',
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.stop();
    await turns();
    pinned('stop() again, with no current player', t.since(), [
        '(current: none; queue: empty at -1)'
    ]);
    check('stop(): counted', t.pm.stopCalls === 2, t.pm.stopCalls);
}

// ---- a queue of two played through

async function aQueueOfTwo() {
    const t = setup();
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.since();
    t.player.ms = 600000;
    t.player.unload();
    await turns();
    pinned('a queue of two: the first ends, the second plays', t.since(), [
        'report stopped: b1 at 6000000000, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next b2',
        'pin stop(false)',
        'pin getDeviceProfile b2',
        'report stopped: b1 at 6000000000, changing',
        'pm playbackstop: pin, b1, next b2',
        'pin play b2 DirectPlay from 0',
        'report start: b2 at 0',
        'pin playbackstart: b2',
        'pm playbackstart: pin, b2',
        '(current: pin; queue: b1,b2 at 1)'
    ]);
    t.player.ms = 600000;
    t.player.unload();
    await turns();
    pinned('a queue of two: the second ends', t.since(), [
        'report stopped: b2 at 6000000000, stopped',
        'pin playbackstop: b2',
        'pm playbackstop: pin, b2, next nothing',
        'pin destroy',
        'pm playerchange: none, was pin',
        '(current: none; queue: empty at -1)'
    ]);
}

// ---- a play over a playing item

async function aPlayOverAPlayingItem() {
    const t = setup();
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.player.ms = 3000;
    await t.pm.play({ items: [book('b2')], startPositionTicks: 100000000 });
    await turns();
    pinned('a play over a playing item', t.since(), [
        'pin stop(false)',
        'pin getDeviceProfile b2',
        'report stopped: b1 at 30000000, changing',
        'pm playbackstop: pin, b1, next b2',
        'pin play b2 DirectPlay from 100000000',
        'report start: b2 at 100000000',
        'pin playbackstart: b2',
        'pm playbackstart: pin, b2',
        '(current: pin; queue: b2 at 0)'
    ]);
}

// ---- a seek the player does itself

async function aSeekThePlayerDoes() {
    const t = setup();
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.pm.seek(1200000000);
    await turns();
    pinned('a seek the player does itself', t.since(), [
        'pm asks the player to seek to 1200000000',
        'pin currentTime(120000)',
        '(current: pin; queue: b1 at 0)'
    ]);
    t.pm.seekRelative(-100000000);
    t.pm.seekPercent(50);
    t.pm.seekMs(1000);
    await turns();
    pinned('seekRelative, seekPercent and seekMs, on to the same seek', t.since(), [
        'pm asks the player to seek to 1100000000',
        'pin currentTime(110000)',
        'pm asks the player to seek to 3000000000',
        'pin currentTime(300000)',
        'pm asks the player to seek to 10000000',
        'pin currentTime(1000)',
        '(current: pin; queue: b1 at 0)'
    ]);
    check('seekPercent and seekMs: recorded', t.pm.percentSeeks.join() === '50' && t.pm.msSeeks.join() === '1000', [t.pm.percentSeeks, t.pm.msSeeks]);
}

// ---- a seek that changes the stream

// A transcode over http that the player cannot seek in: playbackManager asks the server for a stream from the new time.
async function aSeekThatChangesTheStream() {
    const t = setup();
    t.player.canSeek = false;
    await t.pm.play({ items: [flac('f1')] });
    await turns();
    pinned('a transcoded play', t.since(), [
        'pin getDeviceProfile f1',
        'pin play f1 Transcode from 0',
        'pm playerchange: pin, was none',
        'report start: f1 at 0',
        'pin playbackstart: f1',
        'pm playbackstart: pin, f1',
        '(current: pin; queue: f1 at 0)'
    ]);
    t.player.ms = 4000;
    t.pm.seek(1200000000);
    await turns();
    pinned('a seek that changes the stream', t.since(), [
        'pm changes the stream at 1200000000',
        'pin getDeviceProfile f1',
        'pin play f1 Transcode from 1200000000',
        'report progress: f1 at 1200000000, on timeupdate',
        '(current: pin; queue: f1 at 0)'
    ]);
    const urls = t.pm.streamInfos.map(s => s.url);
    pinned('a seek that changes the stream: both addresses, and the position after it', urls.concat(String(t.pm.getCurrentTicks())), [
        'http://srv/Audio/f1/stream.mp3?DeviceId=dev1&MediaSourceId=f1&PlaySessionId=ps1&api_key=token&AudioCodec=mp3&TranscodingContainer=mp3&TranscodingProtocol=http&StartTimeTicks=0&TranscodeReasons=ContainerNotSupported',
        'http://srv/Audio/f1/stream.mp3?DeviceId=dev1&MediaSourceId=f1&PlaySessionId=ps2&api_key=token&AudioCodec=mp3&TranscodingContainer=mp3&TranscodingProtocol=http&StartTimeTicks=1200000000&TranscodeReasons=ContainerNotSupported',
        '1200000000'
    ]);
}

// ---- a play that fails

// An item the server will not transcode: the failed play has nothing to retry with, so it ends in 'playbackerror'.
async function aPlayThatFails() {
    const t = setup();
    t.player.failing = () => true;
    await t.pm.play({ items: [book('b1', { SupportsTranscoding: false }), book('b2')] });
    await turns();
    pinned('a play that fails, for an item that cannot transcode', t.since(), [
        'pin getDeviceProfile b1',
        'pin play b1 DirectPlay from 0',
        'pm playerchange: pin, was none',
        'report start: b1 at 0',
        'pin playbackstart: b1',
        'pm playbackstart: pin, b1',
        'pm playbackerror: PLAYER_ERROR',
        'report stopped: b1 at 0, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next nothing',
        'pin destroy',
        'pm playerchange: none, was pin',
        'message PlaybackError.PLAYER_ERROR',
        '(current: none; queue: empty at -1)'
    ]);
    check('a play that fails: one error, not retried', JSON.stringify(t.pm.errors) === '[{"type":"PLAYER_ERROR","retried":false,"ticks":null}]', t.pm.errors);
}

// ---- an item the player does not take

async function anItemThePlayerDoesNotTake() {
    const t = setup();
    await t.pm.play({ items: [video('v1')] });
    await turns();
    pinned('an item the player does not take, with no current player', t.since(), [
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    await t.pm.play({ items: [book('b2', { notMine: true })] });
    await turns();
    pinned('an item the player does not take, over a playing item', t.since(), [
        'pin stop(true)',
        'pin destroy',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: pin, b1, next b2',
        'pin destroy',
        'pm playerchange: none, was pin',
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: b1 at 0)'
    ]);
}

// ---- a next item the player does not take

// Not as 12.4: there the stopped player is destroyed and nothing plays when no player takes the next item
// (playbackmanager.js v12.4 lines 3583-3590). The fake goes on to nextTrack, which finds no player and cancels: its
// header names the difference, and DogEar's suites rely on it.
async function aNextItemThePlayerDoesNotTake() {
    const t = setup();
    await t.pm.play({ items: [book('b1'), video('v1')] });
    await turns();
    t.since();
    t.player.ms = 600000;
    t.player.unload();
    await turns();
    pinned('a playing item ends, and the next is one the player does not take', t.since(), [
        'report stopped: b1 at 6000000000, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next v1',
        'pm playbackstop: pin, b1, next v1@1',
        'pin stop(true)',
        'pin destroy',
        'report stopped: b1 at 6000000000, changing',
        'pm playbackstop: pin, b1, next v1',
        'pin destroy',
        'pm playerchange: none, was pin',
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: b1,v1 at 0)'
    ]);
}

// ---- the public methods with no current player

// Not as 12.4, each line pinned as the fake answers today: getPlayerState, duration, getCurrentTicks and currentTime
// answer for the attached player, where 12.4 throws "player cannot be null" (playbackmanager.js v12.4 lines 2184-2186,
// 2253-2255, 2273-2275, and 3859 through getCurrentTicks); seekPercent and seekMs go no further, where 12.4's throw
// the same through duration and seek (4012, 4021); increasePlaybackRate and decreasePlaybackRate throw a TypeError,
// where 12.4's do nothing (1117, 1136); getVolume returns nothing, where 12.4's returns 1 (1198).
// Each as a line: what it returned, or what it threw (an Error's message; of another kind, its name, as its message
// is Node's own wording).
function called(pm, name, ...args) {
    try {
        const value = pm[name](...args);
        return `${name}: ${value && typeof value.then === 'function' ? 'a promise' : JSON.stringify(value)}`;
    } catch (e) {
        return `${name}: throws ${e.name === 'Error' ? JSON.stringify(e.message) : e.name}`;
    }
}
async function methodsWithNoCurrentPlayer() {
    const t = setup();
    const all = () => [called(t.pm, 'getCurrentPlayer'), called(t.pm, 'getPlayerInfo'), called(t.pm, 'getPlayerState'), called(t.pm, 'currentItem'),
        called(t.pm, 'currentMediaSource'), called(t.pm, 'playMethod'), called(t.pm, 'duration'), called(t.pm, 'getCurrentTicks'),
        called(t.pm, 'currentTime'), called(t.pm, 'isPlaying'), called(t.pm, 'paused'), called(t.pm, 'pause'), called(t.pm, 'unpause'),
        called(t.pm, 'playPause'), called(t.pm, 'setPlaybackRate', 1.5), called(t.pm, 'getPlaybackRate'), called(t.pm, 'increasePlaybackRate'),
        called(t.pm, 'decreasePlaybackRate'), called(t.pm, 'setVolume', 40), called(t.pm, 'getVolume'), called(t.pm, 'setMute', true),
        called(t.pm, 'isMuted'), called(t.pm, 'getBufferedRanges'), called(t.pm, 'seek', 100000000), called(t.pm, 'seekRelative', 100000000),
        called(t.pm, 'seekPercent', 50), called(t.pm, 'seekMs', 1000), called(t.pm, 'progress'), called(t.pm, 'stop')];
    pinned('the public methods before anything played', all(), [
        'getCurrentPlayer: null',
        'getPlayerInfo: null',
        'getPlayerState: {"PlayState":{"VolumeLevel":100,"IsMuted":false,"IsPaused":false,"PositionTicks":0,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":null,"PlaySessionId":null},"MediaSource":null}',
        'currentItem: throws "player cannot be null"',
        'currentMediaSource: throws "player cannot be null"',
        'playMethod: throws "player cannot be null"',
        'duration: 6000000000',
        'getCurrentTicks: 0',
        'currentTime: 0',
        'isPlaying: false',
        'paused: undefined',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: null',
        'increasePlaybackRate: throws TypeError',
        'decreasePlaybackRate: throws TypeError',
        'setVolume: undefined',
        'getVolume: undefined',
        'setMute: undefined',
        'isMuted: false',
        'getBufferedRanges: []',
        'seek: throws "player cannot be null"',
        'seekRelative: throws "player cannot be null"',
        'seekPercent: undefined',
        'seekMs: undefined',
        'progress: undefined',
        'stop: a promise'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.player.ms = 9000;
    await t.pm.stop();
    await turns();
    t.since();
    pinned('the public methods after a stop', all(), [
        'getCurrentPlayer: null',
        'getPlayerInfo: null',
        'getPlayerState: {"PlayState":{"VolumeLevel":100,"IsMuted":false,"IsPaused":false,"PositionTicks":90000000,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":null,"PlaySessionId":null},"MediaSource":null}',
        'currentItem: throws "player cannot be null"',
        'currentMediaSource: throws "player cannot be null"',
        'playMethod: throws "player cannot be null"',
        'duration: 6000000000',
        'getCurrentTicks: 90000000',
        'currentTime: 9000',
        'isPlaying: false',
        'paused: undefined',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: null',
        'increasePlaybackRate: throws TypeError',
        'decreasePlaybackRate: throws TypeError',
        'setVolume: undefined',
        'getVolume: undefined',
        'setMute: undefined',
        'isMuted: false',
        'getBufferedRanges: []',
        'seek: throws "player cannot be null"',
        'seekRelative: throws "player cannot be null"',
        'seekPercent: undefined',
        'seekMs: undefined',
        'progress: undefined',
        'stop: a promise'
    ]);
    pinned('the public methods with no current player: nothing reaches the player or the server', t.since(), [
        '(current: none; queue: empty at -1)'
    ]);
}

// ---- the waits of a play

// options.delay is each server round trip: a play has three before the player's play() (the items, the checks before
// PlaybackInfo, PlaybackInfo), and an end with a next item one more before the next play begins.
async function theWaitsOfAPlay() {
    const t = setup({ delay: 50 });
    const start = Date.now();
    t.pm.play({ items: [book('b1'), book('b2')] });
    await sleep(1000);
    check('the waits of a play, with delay 50: play() is called 150 ms after the play', t.player.playedAt[0] - start === 150, t.player.playedAt[0] - start);
    const end = Date.now();
    t.player.unload();
    await sleep(1000);
    check('the waits of a play, with delay 50: the next item plays 150 ms after the end', t.player.playedAt[1] - end === 150, t.player.playedAt[1] - end);
    t.player.canSeek = false;
    await t.pm.stop();
    await sleep(1000);
    t.pm.play({ items: [flac('f1')] });
    await sleep(1000);
    const seek = Date.now();
    t.pm.seek(1200000000);
    await sleep(1000);
    check('the waits of a play, with delay 50: a change of stream plays 100 ms after the seek', t.player.playedAt[3] - seek === 100, t.player.playedAt[3] - seek);
}

// ---- a player attached later

async function aPlayerAttachedLater() {
    const t = setup({}, false);
    check('a manager made without a player: pm.player is null', t.pm.player === null);
    check('pm.attach returns the manager', t.pm.attach(t.player) === t.pm);
    check('pm.attach: pm.player, and the player marked local with an empty currentState',
        t.pm.player === t.player && t.player.isLocalPlayer === true && JSON.stringify(t.player.currentState) === '{}');
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.player.ms = 2000;
    t.player.pause();
    await t.pm.stop();
    await turns();
    pinned('a player attached later: a play, a pause and a stop', t.since(), [
        'pin getDeviceProfile b1',
        'pin play b1 DirectPlay from 0',
        'pm playerchange: pin, was none',
        'report start: b1 at 0',
        'pin playbackstart: b1',
        'pm playbackstart: pin, b1',
        'report progress: b1 at 20000000, paused, on pause',
        'pin stop(true)',
        'report stopped: b1 at 20000000, paused, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next nothing',
        'pin destroy',
        'pm playerchange: none, was pin',
        'pin destroy',
        '(current: none; queue: empty at -1)'
    ]);
}

// ---- Jellyfin's own player (options.jellyfinPlayer)

// It takes what the attached player does not. tools/tests/fake-jellyfin-differences.test.js has it in detail.
async function jellyfinsOwnPlayer() {
    const t = setup({ jellyfinPlayer: true });
    const song = (id, more) => book(id, Object.assign({ notMine: true }, more));
    await t.pm.play({ items: [song('s1'), book('b1')] });
    await turns();
    pinned("Jellyfin's player: an item the attached player does not take", t.since(), [
        'pin getDeviceProfile s1',
        "Jellyfin's player plays s1",
        "pm playerchange: Jellyfin's, was none",
        "pm playbackstart: Jellyfin's, nothing",
        "(current: Jellyfin's; queue: s1,b1 at 0)"
    ]);
    t.pm.jellyfinEnded();
    await turns();
    pinned("Jellyfin's player: its item ends, the next goes to the attached player", t.since(), [
        "pm playbackstop: Jellyfin's, nothing, next b1",
        "pm playbackstop: Jellyfin's, nothing, next b1@1",
        'pin getDeviceProfile b1',
        "pm playbackstop: Jellyfin's, nothing, next b1",
        'pin play b1 DirectPlay from 0',
        "pm playerchange: pin, was Jellyfin's",
        'report start: b1 at 0',
        'pin playbackstart: b1',
        'pm playbackstart: pin, b1',
        '(current: pin; queue: s1,b1 at 1)'
    ]);
    await t.pm.play({ items: [song('s2')] });
    await turns();
    pinned("Jellyfin's player: a play over the attached player's item", t.since(), [
        'pin stop(true)',
        'pin destroy',
        'pin getDeviceProfile s2',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: pin, b1, next s2',
        "Jellyfin's player plays s2",
        "pm playerchange: Jellyfin's, was pin",
        "pm playbackstart: Jellyfin's, nothing",
        "(current: Jellyfin's; queue: s2 at 0)"
    ]);
    await t.pm.stop();
    await turns();
    pinned("Jellyfin's player: stop()", t.since(), [
        "pm playbackstop: Jellyfin's, nothing, next nothing",
        "pm playerchange: none, was Jellyfin's",
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [song('s3', { refused: true })] });
    await turns();
    pinned("Jellyfin's player: an item the server refuses", t.since(), [
        'pin getDeviceProfile s3',
        'pm playbackcancelled',
        'message ErrorDefault',
        'a play fails inside playInternal: s3',
        '(current: none; queue: empty at -1)'
    ]);
}

// ---- the Android app's video player (options.videoPlayer)

// It takes Video items, manages its own playlist and never becomes current: after a video over a playing item, the
// player that was stopped and destroyed for it is still the current one.
async function theVideoPlayer() {
    const t = setup({ videoPlayer: { name: 'ExoPlayer' } });
    await t.pm.play({ items: [video('v1')] });
    await turns();
    pinned('the video player: a video with no current player', t.since(), [
        'the video player plays v1',
        '(current: none; queue: v1 at 0)'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    await t.pm.play({ items: [video('v2')] });
    await turns();
    pinned('the video player: a video over a playing item', t.since(), [
        'pin stop(true)',
        'pin destroy',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: pin, b1, next v2',
        'the video player plays v2',
        '(current: pin; queue: v2 at 0)'
    ]);
}

// ---- the run

const SECTIONS = [aPlay, aStop, aQueueOfTwo, aPlayOverAPlayingItem, aSeekThePlayerDoes, aSeekThatChangesTheStream, aPlayThatFails,
    anItemThePlayerDoesNotTake, aNextItemThePlayerDoesNotTake, methodsWithNoCurrentPlayer, theWaitsOfAPlay, aPlayerAttachedLater,
    jellyfinsOwnPlayer, theVideoPlayer];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
