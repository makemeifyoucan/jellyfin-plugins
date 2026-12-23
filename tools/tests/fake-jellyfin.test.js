'use strict';
// tools/fake-jellyfin.js's playbackManager as it behaves today, pinned: each section plays one scenario and compares
// what happened, in order, with the lines written here. The lines are what a run gave, read through before they were
// written down: they say what the fake does, not what jellyfin-web does (tools/tests/fake-jellyfin-differences.test.js
// holds the fake against 12.4). A change to the fake that is meant to keep its behaviour leaves every line as it is.
// One that is meant to change it changes the lines it means to, in the same commit: a failed check prints the whole
// trace it got, ready to compare and copy.
// The players here are small stand-ins that keep their own state and use no media element, so a change to the fake's
// media element moves nothing in this file.
// The first half is the manager around one player (the second argument), the second half the manager with a list of
// players (options.players), which follows jellyfin-web 12.4's playbackmanager.js: its lines were read against that
// file, and a comment cites the line where one matters.
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin.test.js
// FAKE_JELLYFIN=<file>: another copy of the fake (an older one, to see what a change moved).
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, thrown and rejected, the items, the stand-in player, the trace, the pages, pinned, called)
//   One player (the second argument):
//     a play; the tracks an item names; stop(); a queue of two played through; a play over a playing item; a seek the
//     player does itself; a seek that changes the stream; a play that fails; an item the player does not take; a next item the player does not
//     take; the public methods with no current player; the waits of a play; a player attached later; a player that
//     pm.attach replaced; a player that pm.attach replaced inside a handler
//   The stand-ins (options.jellyfinPlayer, options.videoPlayer):
//     Jellyfin's own player; the Android app's video player
//   A list of players (options.players):
//     the order by priority; the player for an item; from one player to another and back; a queue across two players; a
//     next item nobody takes; a next item the list does not model, and a Book next; a first item nobody takes; a play
//     rejected on its way; a player's errors; a stop from a player that is not current; the progress timer's tick; a
//     change to the queue or the repeat mode; the manager's own reads of a player's state; its reads of the queue and of
//     a player's data; its other calls of its own methods; nextTrack and previousTrack with no current player; a listed
//     player made current by its name; the public methods (no current player, the current one, another given, a null
//     given); seekPercent's arithmetic; physical volume control; what is refused; a player that is not in the list,
//     given to a method; a player that comes another way; a player listed twice; a video item in the fake server
//   Named gates (options.hold, pm.hold, pm.release): each gate held and let go; two steps of one gate; a release with
//   nothing waiting; a failed step; the names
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
// What a call threw, or a promise was rejected with: the error's message.
const thrown = fn => {
    try {
        fn();
        return 'nothing thrown';
    } catch (e) {
        return e.message;
    }
};
const rejected = promise => promise.then(() => 'resolved', e => e.message);

// Items: a book direct-plays under PROFILE (m4b), a FLAC book is transcoded to mp3 over http, a video is no audio, an
// ebook is one a list of players does not model.
const book = (id, more) => Object.assign({ Id: id, Name: 'Book ' + id, Type: 'AudioBook', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'm4b', AudioCodec: 'aac' }, more);
const flac = (id, more) => book(id, Object.assign({ Container: 'flac', AudioCodec: 'flac' }, more));
const video = id => ({ Id: id, Name: 'Video ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' });
const ebook = { Id: 'e1', Name: 'An ebook', Type: 'Book', MediaType: 'Book', ServerId: 'srv1' };
const PROFILE = {
    DirectPlayProfiles: [{ Type: 'Audio', Container: 'm4b,mp3', AudioCodec: 'aac,mp3' }],
    TranscodingProfiles: [{ Type: 'Audio', Context: 'Streaming', Container: 'mp3', AudioCodec: 'mp3', Protocol: 'http' }]
};

// A player as playbackManager sees one, with its own state and no media element: a position in milliseconds (as an
// HTML player's currentTime()), a source while it holds one, and 'stopped' when a stop or an end takes the source away
// (an HTML player's onEndedInternal). It takes Audio items, but for one marked notMine. Every call that matters goes
// into the trace under its tag. Switches a test sets: failing (a function of the stream info: its play rejects),
// canSeek (false: playbackManager has to change the stream to seek), noProfile (its device profile rejects).
// more: properties of its own, over these (a name, an id, a priority, what it takes).
function standIn(window, Events, log, tag, more) {
    const p = {
        name: 'Pin Player', id: 'pinplayer', ms: 0, length: 600, volume: 100, muted: false, isPaused: false, rate: 1, src: null,
        failing: null, canSeek: true, noProfile: false,
        useServerPlaybackInfoForAudio: true, // as DogEar's player: an audio item is asked of the server too
        canPlayMediaType: type => type === 'Audio',
        canPlayItem: item => !item.notMine,
        getDeviceProfile(item, options) {
            log(`${tag} getDeviceProfile ${item.Id}${options && options.isRetry ? ' (a retry)' : ''}`);
            return p.noProfile ? window.Promise.reject(new Error('the stand-in has no profile')) : window.Promise.resolve(PROFILE);
        },
        play(streamInfo) {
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
    return Object.assign(p, more);
}

// The trace: playbackManager's events, its reports to the server and its messages, in the order they come, beside the
// players' own lines. A player is named by its tag (pin, or its name), an item by its id, a queue entry as id@index.
const now = state => (state && state.NowPlayingItem ? state.NowPlayingItem.Id : 'nothing');
function traced(pm, Events, log, tags) {
    const who = p => (p ? tags.get(p) || p.name || 'a player' : 'none');
    const next = n => (n ? (n.item ? `${n.item.Id}@${n.index}` : n.Id) : 'nothing');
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

// A page: its window, its trace, and stand-ins made under a tag (add), each with its own 'playbackstart' and
// 'playbackstop' in the trace. manage(pm) puts the manager's lines in the trace too and gives since(): what has
// happened since the last call, and the state it left (the current player and the queue).
function page() {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const Events = eventsOf(window);
    const trace = [];
    const log = line => trace.push(line);
    const tags = new Map();
    const add = (tag, more) => {
        const p = standIn(window, Events, log, tag, more);
        tags.set(p, tag);
        Events.on(p, 'playbackstart', (e, state) => log(`${tag} playbackstart: ${state.NowPlayingItem.Id}`));
        Events.on(p, 'playbackstop', (e, state) => log(`${tag} playbackstop: ${now(state)}`));
        return p;
    };
    const manage = pm => {
        if (pm.jellyfinPlayer) {
            tags.set(pm.jellyfinPlayer, "Jellyfin's");
        }
        traced(pm, Events, log, tags);
        return () => {
            const lines = trace.splice(0);
            lines.push(`(current: ${pm.getCurrentPlayer() ? tags.get(pm.getCurrentPlayer()) : 'none'}; queue: ${pm.playlist.map(i => i.Id).join() || 'empty'} at ${pm.index})`);
            return lines;
        };
    };
    return { window, Events, add, manage };
}

// A page with the fake's playbackManager and the stand-in as its one player (attach false: made without it).
function setup(options, attach) {
    const t = page();
    const player = t.add('pin');
    const pm = makePlaybackManager(t.window, attach === false ? null : player, Object.assign({ errorDelay: 0 }, options));
    return Object.assign(t, { player, pm, since: t.manage(pm) });
}

// A page with a list of players: each a stand-in under its tag (its name and id too), with what is given for it.
// audio and video are the two most sections use: one takes Audio items, the other Video items. The server answers
// DirectPlay for every item (options.answer), so that a video's play does not depend on how the fake server answers
// for videos.
function setupList(specs, options) {
    const t = page();
    const players = specs.map(([tag, more]) => t.add(tag, Object.assign({ name: tag, id: tag }, more)));
    const pm = makePlaybackManager(t.window, null, Object.assign({ players, errorDelay: 0, answer: () => 'DirectPlay' }, options));
    const by = {};
    players.forEach(p => { by[p.name] = p; });
    return Object.assign(t, { players, by, pm, since: t.manage(pm) });
}
const AUDIO = ['audio', {}];
const VIDEO = ['video', { canPlayMediaType: type => type === 'Video' }];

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

// ---- a play: the tracks an item names

// Without a list the server's answer has made-up streams, whatever the item says of its own (with one: pickTracks).
async function tracksWithoutAList() {
    const t = setup();
    await t.pm.play({ items: [book('b1', { MediaStreams: [{ Type: 'Audio', Codec: 'flac', Index: 4 }], DefaultAudioStreamIndex: 4, DefaultSubtitleStreamIndex: 2, Bitrate: 9e9 })] });
    await turns();
    const { method, source } = t.pm.playbackInfos[0];
    pinned("a play: an item's own tracks are not read", [method, source.MediaStreams, source.DefaultAudioStreamIndex, 'DefaultSubtitleStreamIndex' in source],
        ['DirectPlay', [{ Type: 'Audio', Codec: 'aac', Index: 0 }], 0, false]);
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
// is Node's own wording). An item or a media source in what it returned is written as its id.
// (and the moment a play started, which moves with the clock, as <now>, and an entry's id, one of the page's count)
const byId = (key, value) => (key === 'PlaybackStartTimeTicks' && value ? '<now>' : key === 'PlaylistItemId' ? '<entry>'
    : value && typeof value === 'object' && value.Id ? '<' + value.Id + '>' : value);
function called(pm, name, ...args) {
    try {
        const value = pm[name](...args);
        return `${name}: ${value && typeof value.then === 'function' ? 'a promise' : JSON.stringify(value, byId)}`;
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

// options.delay is each server round trip: a play of items given has two before the player's play() (the checks before
// PlaybackInfo, PlaybackInfo), a play by ids three (the items first), and an end with a next item one more than the two
// before the next play begins.
// Counted as the fake's waits of that length begun before each play(), not in time: a timer that fires late (the
// virtual clock's switches, real time) does not change the count.
async function theWaitsOfAPlay() {
    const delay = 50;
    const t = setup({ delay, library: { b3: book('b3') } });
    let trips = 0;
    const setTimeout = t.window.setTimeout;
    t.window.setTimeout = function (fn, ms) {
        trips += ms === delay ? 1 : 0;
        return setTimeout.apply(this, arguments);
    };
    const tripsAt = [];
    const play = t.player.play;
    t.player.play = function () {
        tripsAt.push(trips);
        return play.apply(this, arguments);
    };
    t.pm.play({ items: [book('b1'), book('b2')] });
    await sleep(1000);
    check('the waits of a play, with delay 50: play() is called two round trips after a play of items given', tripsAt[0] === 2, tripsAt);
    const end = trips;
    t.player.unload();
    await sleep(1000);
    check('the waits of a play, with delay 50: the next item plays three round trips after the end', tripsAt[1] - end === 3, tripsAt);
    t.player.canSeek = false;
    await t.pm.stop();
    await sleep(1000);
    t.pm.play({ items: [flac('f1')] });
    await sleep(1000);
    const seek = trips;
    t.pm.seek(1200000000);
    await sleep(1000);
    check('the waits of a play, with delay 50: a change of stream plays two round trips after the seek', tripsAt[3] - seek === 2, tripsAt);
    await t.pm.stop();
    await sleep(1000);
    const byIds = trips;
    t.pm.play({ ids: ['b3'] });
    await sleep(1000);
    check('the waits of a play, with delay 50: a play by ids calls play() three round trips after', tripsAt[4] - byIds === 3, tripsAt);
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

// ---- a player that pm.attach replaced

// Without a list there is one player, the one attached last: a 'stopped' or an 'error' on a player it replaced is
// handled for the attached one, as that player's timeupdate, pause, unpause and volumechange are.
async function aReplacedPlayersEvents() {
    const t = setup();
    const second = t.add('second');
    t.pm.attach(second);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.Events.trigger(t.player, 'stopped');
    await turns();
    pinned("a replaced player: its 'stopped' is handled for the attached player", t.since(), [
        'report stopped: b1 at 0, stopped',
        'second playbackstop: b1',
        'pm playbackstop: second, b1, next nothing',
        'second destroy',
        'pm playerchange: none, was second',
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [book('b2')] });
    await turns();
    t.since();
    t.Events.trigger(t.player, 'error', [{ type: 'mediadecodeerror' }]);
    await turns();
    pinned("a replaced player: its 'error' is handled for the attached player", t.since(), [
        'pm changes the stream at undefined {"EnableDirectPlay":false,"EnableDirectStream":false,"AllowVideoStreamCopy":false,"AllowAudioStreamCopy":null}',
        'second getDeviceProfile b2 (a retry)',
        'second play b2 Transcode from 0',
        'report progress: b2 at 0, on timeupdate',
        '(current: second; queue: b2 at 0)'
    ]);
    // Work under way goes on in the attached player too: a play whose device profile was asked of the player before,
    // and a change of stream
    const attachAsProfileIsAsked = (u, tag) => {
        const next = u.add(tag);
        const profile = u.player.getDeviceProfile;
        u.player.getDeviceProfile = function () {
            const answer = profile.apply(this, arguments);
            u.pm.attach(next);
            return answer;
        };
    };
    const u = setup();
    attachAsProfileIsAsked(u, 'third');
    await u.pm.play({ items: [book('b1')] });
    await turns();
    pinned('a player replaced once its device profile was asked: the play goes on in the attached one', u.since(), [
        'pin getDeviceProfile b1',
        'third play b1 DirectPlay from 0',
        'pm playerchange: third, was none',
        'report start: b1 at 0',
        'third playbackstart: b1',
        'pm playbackstart: third, b1',
        '(current: third; queue: b1 at 0)'
    ]);
    const v = setup();
    await v.pm.play({ items: [flac('f1')] });
    await turns();
    v.since();
    v.player.canSeek = false;
    attachAsProfileIsAsked(v, 'fourth');
    v.pm.seek(1200000000);
    await turns();
    pinned('a player replaced as its stream changes: the change goes on in the attached one', v.since(), [
        'pm changes the stream at 1200000000',
        'pin getDeviceProfile f1',
        'fourth play f1 Transcode from 1200000000',
        'report progress: f1 at 1200000000, on timeupdate',
        '(current: pin; queue: f1 at 0)'
    ]);
}

// ---- a player that pm.attach replaced inside a handler

// Without a list, a handler of one of the manager's events that attaches another player changes the player for the
// rest of the step it is in: what follows the event is done to the attached one.
async function aPlayerReplacedInAHandler() {
    const replacedIn = async (target, event, ended) => {
        const t = setup();
        const next = t.add('next');
        if (ended) {
            await t.pm.play({ items: [book('b1')] });
            await turns();
            t.since();
        }
        let once = false;
        t.Events.on(target(t), event, () => {
            if (!once) {
                once = true;
                t.pm.attach(next);
            }
        });
        if (ended) {
            t.player.unload();
        } else {
            await t.pm.play({ items: [book('b1')] });
        }
        await turns();
        return t.since();
    };
    pinned("a player replaced in a 'playerchange' handler as its play starts", await replacedIn(t => t.pm, 'playerchange'), [
        'pin getDeviceProfile b1',
        'pin play b1 DirectPlay from 0',
        'pm playerchange: pin, was none',
        'report start: b1 at 0',
        'next playbackstart: b1',
        'pm playbackstart: next, b1',
        '(current: pin; queue: b1 at 0)'
    ]);
    pinned("a player replaced in its own 'playbackstart' handler", await replacedIn(t => t.player, 'playbackstart'), [
        'pin getDeviceProfile b1',
        'pin play b1 DirectPlay from 0',
        'pm playerchange: pin, was none',
        'report start: b1 at 0',
        'pin playbackstart: b1',
        'pm playbackstart: next, b1',
        '(current: pin; queue: b1 at 0)'
    ]);
    pinned("a player replaced in its own 'playbackstop' handler as its item ends", await replacedIn(t => t.player, 'playbackstop', true), [
        'report stopped: b1 at 0, stopped',
        'pin playbackstop: b1',
        'pm playbackstop: pin, b1, next nothing',
        'next destroy',
        'pm playerchange: none, was pin',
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

// ---- a list: the order by priority

// initMediaPlayer (playbackmanager.js v12.4 lines 3717-3721) sorts the list each time a player joins it.
async function theOrderByPriority() {
    const t = setupList([['c', { priority: 2 }], ['a', { priority: -1 }], ['b', {}], ['b2', { priority: 0 }]]);
    const order = () => t.pm.getPlayers().map(p => p.name).join();
    check('a list: by priority, lowest first, equal ones in the order given', order() === 'a,b,b2,c', order());
    check('a list: each player is set up (local, an empty currentState)',
        t.players.every(p => p.isLocalPlayer === true && JSON.stringify(p.currentState) === '{}'));
    check('a list: pm.player is null, and getPlayers() is one list', t.pm.player === null && t.pm.getPlayers() === t.pm.getPlayers());
    const first = t.add('first', { name: 'first', id: 'first', priority: -5 }), last = t.add('last', { name: 'last', id: 'last' });
    check('a list: pm.attach returns the manager', t.pm.attach(first) === t.pm);
    t.pm.attach(last);
    check('a list: pm.attach puts a player in by its priority, after its equals', order() === 'first,a,b,b2,last,c', order());
    check('a list: an attached player is set up too', first.isLocalPlayer === true && JSON.stringify(first.currentState) === '{}');
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    first.ms = 2000;
    first.pause();
    pinned('a list: an attached player gets the play, and its pause is reported', t.since(), [
        'report progress: b1 at 20000000, paused, on pause',
        '(current: first; queue: b1 at 0)'
    ]);
}

// ---- a list: the player for an item

// getPlayer (3054-3070): canPlayMediaType, then canPlayItem if the player has one. Every player is asked, as 12.4's
// filter asks them; the first by priority that takes the item plays it.
async function thePlayerForAnItem() {
    const asked = [];
    const asks = (tag, takes) => (item, playOptions) => {
        asked.push(`${tag} is asked for ${item.Id}${playOptions ? '' : ', with no play options'}`);
        return takes(item);
    };
    const t = setupList([
        ['plain', { priority: 3, canPlayItem: undefined }],
        ['picky', { priority: 1, canPlayItem: asks('picky', item => !item.notMine) }],
        ['other', { priority: 2, canPlayItem: asks('other', item => !!item.forOther) }]]);
    const played = async item => {
        await t.pm.play({ items: [item] });
        await turns();
        return asked.splice(0).concat(t.since().filter(line => / play |current/.test(line)));
    };
    pinned('a list: the first player by priority that takes the item', await played(book('b1')), [
        'picky is asked for b1',
        'other is asked for b1',
        'picky play b1 DirectPlay from 0',
        '(current: picky; queue: b1 at 0)'
    ]);
    pinned('a list: the next one that takes it, when the first does not', await played(book('b2', { notMine: true, forOther: true })), [
        'picky is asked for b2',
        'other is asked for b2',
        'other play b2 DirectPlay from 0',
        '(current: other; queue: b2 at 0)'
    ]);
    pinned('a list: a player without canPlayItem takes an item by its media type', await played(book('b3', { notMine: true })), [
        'picky is asked for b3',
        'other is asked for b3',
        'plain play b3 DirectPlay from 0',
        '(current: plain; queue: b3 at 0)'
    ]);
    pinned('a list: a media type nobody plays (canPlayItem is not asked)', await played(video('v1')), [
        '(current: none; queue: b3 at 0)'
    ]);
}

// ---- a list: from one player to another and back

async function fromOnePlayerToAnother() {
    const t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    pinned('a list: a play with no current player', t.since(), [
        'audio getDeviceProfile b1',
        'audio play b1 DirectPlay from 0',
        'pm playerchange: audio, was none',
        'report start: b1 at 0',
        'audio playbackstart: b1',
        'pm playbackstart: audio, b1',
        '(current: audio; queue: b1 at 0)'
    ]);
    t.by.audio.ms = 3000;
    await t.pm.play({ items: [video('v1')] });
    await turns();
    // stop(true) on the player that is left (3628-3630), a 'playbackstop' that names the new item (3643-3648), then
    // the new item's player becomes the current one as its play starts
    pinned('a list: audio to video', t.since(), [
        'audio stop(true)',
        'audio destroy',
        'video getDeviceProfile v1',
        'report stopped: b1 at 30000000, changing',
        'pm playbackstop: audio, b1, next v1',
        'video play v1 DirectPlay from 0',
        'pm playerchange: video, was audio',
        'report start: v1 at 0',
        'video playbackstart: v1',
        'pm playbackstart: video, v1',
        '(current: video; queue: v1 at 0)'
    ]);
    await t.pm.play({ items: [book('b2')] });
    await turns();
    pinned('a list: video back to audio', t.since(), [
        'video stop(true)',
        'video destroy',
        'audio getDeviceProfile b2',
        'report stopped: v1 at 0, changing',
        'pm playbackstop: video, v1, next b2',
        'audio play b2 DirectPlay from 0',
        'pm playerchange: audio, was video',
        'report start: b2 at 0',
        'audio playbackstart: b2',
        'pm playbackstart: audio, b2',
        '(current: audio; queue: b2 at 0)'
    ]);
    await t.pm.play({ items: [book('b3')] });
    await turns();
    // the new item is the current player's own too: stop(false) (3625-3627)
    pinned('a list: the same player twice', t.since(), [
        'audio stop(false)',
        'audio getDeviceProfile b3',
        'report stopped: b2 at 0, changing',
        'pm playbackstop: audio, b2, next b3',
        'audio play b3 DirectPlay from 0',
        'report start: b3 at 0',
        'audio playbackstart: b3',
        'pm playbackstart: audio, b3',
        '(current: audio; queue: b3 at 0)'
    ]);
}

// ---- a list: a queue across two players

const nextEntry = pm => {
    const next = pm._playQueueManager.getNextItemInfo();
    return next ? `${next.item.Id}@${next.index}` : 'none';
};
async function aQueueAcrossTwoPlayers() {
    const t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1'), video('v1')] });
    await turns();
    t.since();
    check("a list: _playQueueManager.getNextItemInfo() is the queue's next entry", nextEntry(t.pm) === 'v1@1', nextEntry(t.pm));
    t.by.audio.ms = 600000;
    t.by.audio.unload();
    await turns();
    // Three 'playbackstop' events, in 12.4's order: the end's (3580-3581), the one that names the queue's entry
    // because the next item is another player's (3601-3608), and onPlaybackChanging's (3643-3648)
    pinned("a list: an item ends, and the next is another player's", t.since(), [
        'report stopped: b1 at 6000000000, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next v1',
        'pm playbackstop: audio, b1, next v1@1',
        'audio stop(true)',
        'audio destroy',
        'video getDeviceProfile v1',
        'report stopped: b1 at 6000000000, changing',
        'pm playbackstop: audio, b1, next v1',
        'video play v1 DirectPlay from 0',
        'pm playerchange: video, was audio',
        'report start: v1 at 0',
        'video playbackstart: v1',
        'pm playbackstart: video, v1',
        '(current: video; queue: b1,v1 at 1)'
    ]);
    check('a list: _playQueueManager.getNextItemInfo() with nothing next', nextEntry(t.pm) === 'none', nextEntry(t.pm));
    t.by.video.unload();
    await turns();
    pinned('a list: the last item ends', t.since(), [
        'report stopped: v1 at 0, stopped',
        'video playbackstop: v1',
        'pm playbackstop: video, v1, next nothing',
        'video destroy',
        'pm playerchange: none, was video',
        '(current: none; queue: empty at -1)'
    ]);
    // a Video goes on only with the user's EnableNextEpisodeAutoPlay (3597-3599): without it nothing more happens, and
    // the player that ended stays the current one (it is destroyed only when no player takes the next item)
    const off = setupList([AUDIO, VIDEO], { nextEpisodeAutoPlay: false });
    await off.pm.play({ items: [book('b1'), video('v1')] });
    await turns();
    off.since();
    off.by.audio.unload();
    await turns();
    pinned('a list: a video next, with nextEpisodeAutoPlay off', off.since(), [
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next v1',
        '(current: audio; queue: b1,v1 at 0)'
    ]);
}

// ---- a list: a next item nobody takes

// 12.4 (3583-3590): the next item's player is looked up; with none the stopped player is destroyed and is no longer
// the current one, nothing plays, and the queue is kept (it is reset only with nothing next, 3576-3578).
async function aNextItemNobodyTakes() {
    const t = setupList([AUDIO]);
    await t.pm.play({ items: [book('b1'), video('v1')] });
    await turns();
    t.since();
    t.by.audio.ms = 600000;
    t.by.audio.unload();
    await turns();
    pinned('a list: an item ends, and nobody takes the next', t.since(), [
        'report stopped: b1 at 6000000000, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next v1',
        'audio destroy',
        'pm playerchange: none, was audio',
        '(current: none; queue: b1,v1 at 0)'
    ]);
}

// ---- a list: a next item the list does not model, and a Book next

// An item without an Id or a Photo, put in the queue (pm.play refuses one), that comes up at an item's end is refused
// before any player is asked for it: it is in failedPlays, and the ended player is destroyed and no longer current, as
// when nobody takes the next. A Book is modelled: its player plays it by its address (2660-2675), with no device
// profile and no PlaybackInfo, after the second 'playbackstop' for another player (3594-3611).
async function aNextItemNotModelled() {
    const asked = [];
    const reader = ['reader', { canPlayMediaType: type => { asked.push(type); return type === 'Book' || type === 'Photo'; } }];
    let t = setupList([AUDIO, reader]);
    await t.pm.play({ items: [book('b1')] });
    await t.pm.queue({ items: [ebook] });
    await turns();
    t.since();
    asked.length = 0;
    t.by.audio.unload();
    await turns();
    pinned('a list: an item ends, and the next is a Book', t.since().concat(`the reader was asked ${asked.length} times`, JSON.stringify(t.pm.failedPlays)), [
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next e1',
        'pm playbackstop: audio, b1, next e1@1',
        'audio stop(true)',
        'audio destroy',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: audio, b1, next e1',
        'reader play e1 DirectPlay from 0',
        'pm playerchange: reader, was audio',
        'report start: e1 at 0',
        'reader playbackstart: e1',
        'pm playbackstart: reader, e1',
        '(current: reader; queue: b1,e1 at 1)',
        'the reader was asked 2 times',
        '[]'
    ]);
    t = setupList([AUDIO, reader]);
    await t.pm.play({ items: [book('b1')] });
    await t.pm.queue({ items: [{ Id: 'ph1', Name: 'A photo', Type: 'Photo', MediaType: 'Photo', ServerId: 'srv1' }] });
    await turns();
    t.since();
    asked.length = 0;
    t.by.audio.unload();
    await turns();
    pinned('a list: an item ends, and the next is a Photo', t.since().concat(`the reader was asked ${asked.length} times`, JSON.stringify(t.pm.failedPlays)), [
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next ph1',
        'a play fails inside playInternal: ph1',
        'audio destroy',
        'pm playerchange: none, was audio',
        '(current: none; queue: b1,ph1 at 0)',
        'the reader was asked 0 times',
        '[{"itemId":"ph1","error":"not modelled: a Photo (ph1)"}]'
    ]);
}

// ---- a list: a first item nobody takes

// 12.4 (2651-2658, cancelPlayback 2419-2428): the current player, if there is one, destroyed and no longer current,
// 'playbackcancelled', the message ErrorPlayerNotFound.
async function aFirstItemNobodyTakes() {
    const t = setupList([AUDIO]);
    await t.pm.play({ items: [video('v1')] });
    await turns();
    pinned('a list: an item nobody takes, with no current player', t.since(), [
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    await t.pm.play({ items: [video('v2')] });
    await turns();
    pinned('a list: an item nobody takes, over a playing item', t.since(), [
        'audio stop(true)',
        'audio destroy',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: audio, b1, next v2',
        'audio destroy',
        'pm playerchange: none, was audio',
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: b1 at 0)'
    ]);
    const none = setupList([]);
    await none.pm.play({ items: [book('b1')] });
    await turns();
    pinned('an empty list: nobody takes anything', none.since(), [
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: empty at -1)'
    ]);
}

// ---- a list: a play rejected on its way

// A device profile that rejects fails the play before the player's play() (onPlaybackRejection, 2436-2452): the
// current player, whichever it is, destroyed and no longer current (cancelPlayback), then the message ErrorDefault.
async function aPlayRejectedOnItsWay() {
    const t = setupList([AUDIO, VIDEO]);
    t.by.video.noProfile = true;
    await t.pm.play({ items: [video('v1')] });
    await turns();
    pinned('a list: a device profile that rejects, with no current player', t.since(), [
        'video getDeviceProfile v1',
        'pm playbackcancelled',
        'message ErrorDefault',
        'a play fails inside playInternal: v1',
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    await t.pm.play({ items: [video('v2')] });
    await turns();
    pinned('a list: a device profile that rejects, over a playing item', t.since(), [
        'audio stop(true)',
        'audio destroy',
        'video getDeviceProfile v2',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: audio, b1, next v2',
        'audio destroy',
        'pm playerchange: none, was audio',
        'pm playbackcancelled',
        'message ErrorDefault',
        'a play fails inside playInternal: v2',
        '(current: none; queue: b1 at 0)'
    ]);
}

// ---- a list: a player's errors

// onPlaybackError (3496-3532) and the ways to it, for a listed player: a play() that rejects (2778-2781), the player's
// own 'error', a retry by a change of stream, a change of stream whose play() rejects (1817), and a 'stopped' that
// comes while the stream changes, which is left alone (3537-3539). The server answers as it would (no options.answer).
async function aListedPlayersErrors() {
    let t = setupList([AUDIO, VIDEO], { answer: undefined });
    t.by.audio.failing = () => true;
    await t.pm.play({ items: [book('b1', { SupportsTranscoding: false }), book('b2')] });
    await turns();
    pinned('a list: a play that fails, for an item that cannot transcode', t.since().concat(JSON.stringify(t.pm.errors)), [
        'audio getDeviceProfile b1',
        'audio play b1 DirectPlay from 0',
        'pm playerchange: audio, was none',
        'report start: b1 at 0',
        'audio playbackstart: b1',
        'pm playbackstart: audio, b1',
        'pm playbackerror: PLAYER_ERROR',
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next nothing',
        'audio destroy',
        'pm playerchange: none, was audio',
        'message PlaybackError.PLAYER_ERROR',
        '(current: none; queue: empty at -1)',
        '[{"type":"PLAYER_ERROR","retried":false,"ticks":null}]'
    ]);
    t = setupList([AUDIO, VIDEO], { answer: undefined });
    t.by.audio.failing = streamInfo => streamInfo.playMethod === 'DirectPlay';
    await t.pm.play({ items: [book('b1')] });
    await turns();
    pinned('a list: a play that fails and is retried as a transcode', t.since().concat(JSON.stringify(t.pm.errors)), [
        'audio getDeviceProfile b1',
        'audio play b1 DirectPlay from 0',
        'pm playerchange: audio, was none',
        'report start: b1 at 0',
        'audio playbackstart: b1',
        'pm playbackstart: audio, b1',
        'pm changes the stream at undefined {"EnableDirectPlay":false,"EnableDirectStream":false,"AllowVideoStreamCopy":false,"AllowAudioStreamCopy":null}',
        'audio getDeviceProfile b1 (a retry)',
        'audio play b1 Transcode from 0',
        'report progress: b1 at 0, on timeupdate',
        '(current: audio; queue: b1 at 0)',
        '[{"type":"PLAYER_ERROR","retried":true}]'
    ]);
    t.pm.setActivePlayer('video');
    t.since();
    t.Events.trigger(t.by.audio, 'error', [{ type: 'mediadecodeerror' }]);
    await turns();
    pinned("a list: an 'error' on a player that plays and is not the current one", t.since().concat(JSON.stringify(t.pm.errors.slice(1))), [
        'pm changes the stream at undefined {"EnableDirectPlay":false,"EnableDirectStream":false,"AllowVideoStreamCopy":false,"AllowAudioStreamCopy":false}',
        'audio getDeviceProfile b1 (a retry)',
        'audio play b1 Transcode from 0',
        'report progress: b1 at 0, on timeupdate',
        '(current: video; queue: b1 at 0)',
        '[{"type":"mediadecodeerror","retried":true}]'
    ]);
    // a seek that changes the stream: the player's 'stopped' as the new stream loads is not an end, and a play() of
    // the new stream that rejects (once) is an error of that player, retried
    t = setupList([AUDIO], { answer: undefined });
    t.by.audio.canSeek = false;
    await t.pm.play({ items: [flac('f1')] });
    await turns();
    t.since();
    let rejections = 1;
    t.by.audio.failing = () => rejections-- > 0;
    const play = t.by.audio.play;
    t.by.audio.play = function () {
        t.Events.trigger(t.by.audio, 'stopped');
        return play.apply(this, arguments);
    };
    t.pm.seek(1200000000);
    await turns();
    pinned("a list: a 'stopped' as the stream changes, and a new stream whose play() rejects", t.since().concat(JSON.stringify(t.pm.errors)), [
        'pm changes the stream at 1200000000',
        'audio getDeviceProfile f1',
        'audio play f1 Transcode from 1200000000',
        'pm changes the stream at 1200000000 {"EnableDirectPlay":false,"EnableDirectStream":false,"AllowVideoStreamCopy":false,"AllowAudioStreamCopy":null}',
        'audio getDeviceProfile f1 (a retry)',
        'audio play f1 Transcode from 1200000000',
        'report progress: f1 at 1200000000, on timeupdate',
        '(current: audio; queue: f1 at 0)',
        '[{"type":"PLAYER_ERROR","retried":true,"ticks":1200000000}]'
    ]);
}

// ---- a list: a stop from a player that is not current

// onPlaybackStopped runs for the player that reports the stop (3535). With nothing next that player is destroyed
// (3586-3590), and removeCurrentPlayer leaves a current player that has another id (945-951).
async function aStopFromAPlayerNotCurrent() {
    const t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.by.video.src = 'something left over';
    t.by.video.unload();
    await turns();
    pinned("a list: another player's stop, with nothing next in the queue", t.since(), [
        'video playbackstop: nothing',
        'pm playbackstop: video, nothing, next nothing',
        'video destroy',
        '(current: audio; queue: empty at -1)'
    ]);
    check('a list: the current player still plays its item',
        t.pm.getCurrentPlayer() === t.by.audio && t.pm.isPlaying() && t.pm.currentItem(t.by.audio).Id === 'b1');
}

// ---- a list: the progress timer's tick

async function theProgressTick() {
    const t = setupList([AUDIO, VIDEO]);
    t.pm.progress();
    pinned('a list: pm.progress() with no current player', t.since(), [
        '(current: none; queue: empty at -1)'
    ]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.by.audio.ms = 4000;
    t.pm.progress();
    pinned('a list: pm.progress() with a current player', t.since(), [
        'report progress: b1 at 40000000, on timeupdate',
        '(current: audio; queue: b1 at 0)'
    ]);
    // a player's own events are reported for that player (3659-3677): one with nothing loaded has nothing to report
    t.by.video.pause();
    t.by.audio.pause();
    pinned("a list: each player's pause, reported for the player it is on", t.since(), [
        'report progress: b1 at 40000000, paused, on pause',
        '(current: audio; queue: b1 at 0)'
    ]);
    // The tick is each player's own timer, started as its play starts and stopped at its stop or a play over it (3400,
    // 3541, 3622): it reports for a player that plays, the current one or not
    t.by.audio.unpause();
    t.pm.setActivePlayer('video');
    t.since();
    t.pm.progress();
    pinned('a list: pm.progress() for a player that plays and is not the current one', t.since(), [
        'report progress: b1 at 40000000, on timeupdate',
        '(current: video; queue: b1 at 0)'
    ]);
    await t.pm.stop(t.by.audio);
    await turns();
    t.since();
    t.pm.progress();
    pinned('a list: pm.progress() once that player has stopped', t.since(), [
        '(current: video; queue: empty at -1)'
    ]);
    // A stopped player has nothing to report either way, so the timer's stops are seen in the reads a tick makes of
    // pm.getPlayerState: none for a player that stopped (3541), none for one a play went over (3622)
    const u = setupList([AUDIO, VIDEO]);
    const reads = [];
    const inner = u.pm.getPlayerState;
    u.pm.getPlayerState = function (p) {
        reads.push(p.name);
        return inner.apply(this, arguments);
    };
    const tick = () => {
        reads.length = 0;
        u.pm.progress();
        return reads.join() || 'none';
    };
    await u.pm.play({ items: [book('b1')] });
    await turns();
    const playing = tick();
    await u.pm.play({ items: [video('v1')] });
    await turns();
    const moved = tick();
    await u.pm.stop();
    await turns();
    pinned('a list: the players a tick reads, as one plays, after a play in another, after a stop', [playing, moved, tick()], [
        'audio',
        'video',
        'none'
    ]);
}

// ---- a list: a change to the queue or the repeat mode

// 12.4 reports progress for a player's repeatmodechange, shufflequeuemodechange, playlistitemmove, playlistitemremove
// and playlistitemadd too (3679-3702, bound at 3739-3743). Without a list the fake reports none of them.
const queueChanges = async t => {
    await t.pm.play({ items: [book('b1'), book('b2'), book('b3')] });
    await turns();
    t.since();
    t.pm.setRepeatMode('RepeatAll');
    await t.pm.queue({ items: [book('b4')] });
    t.pm.movePlaylistItem(t.pm.playlist[3].PlaylistItemId, 1);
    await t.pm.removeFromPlaylist([t.pm.playlist[2].PlaylistItemId]);
    t.Events.trigger(t.pm.getCurrentPlayer(), 'shufflequeuemodechange');
    await turns();
    return t.since();
};
async function aChangeToTheQueue() {
    pinned('a list: a change to the queue or the repeat mode is reported', await queueChanges(setupList([AUDIO])), [
        'report progress: b1 at 0, on repeatmodechange',
        'report progress: b1 at 0, on playlistitemadd',
        'report progress: b1 at 0, on playlistitemmove',
        'report progress: b1 at 0, on playlistitemremove',
        'report progress: b1 at 0, on shufflequeuemodechange',
        '(current: audio; queue: b1,b4,b3 at 0)'
    ]);
    pinned('one player: a change to the queue or the repeat mode is not reported', await queueChanges(setup()), [
        '(current: pin; queue: b1,b4,b3 at 0)'
    ]);
}

// ---- a list: the manager's own reads of a player's state

// 12.4 reads a player's state through the manager itself (self.getPlayerState: 3388 for a start, 3777 for progress,
// 3615 for a play over it, 3544 for a stop), so a wrapper on pm.getPlayerState sees each read and what it returns is
// what gets reported. Web Client Fixes swaps it that way around a stop.
async function theManagersOwnReads() {
    const t = setupList([AUDIO, VIDEO]);
    const own = t.pm.getPlayerState;
    const reads = [];
    t.pm.getPlayerState = function (p) {
        const state = own.apply(this, arguments);
        reads.push(p ? p.name : 'no player given');
        state.PlayState.PositionTicks = 777;
        return state;
    };
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.Events.trigger(t.by.audio, 'timeupdate');
    t.pm.progress();
    await t.pm.play({ items: [book('b3'), book('b4')] });
    await turns();
    t.by.audio.unload();
    await turns();
    await t.pm.stop();
    await turns();
    pinned("a list: every report carries what a wrapper on pm.getPlayerState returned",
        t.since().filter(line => /^report/.test(line)).concat(`read for: ${reads.join()}`), [
        'report start: b1 at 777',
        'report progress: b1 at 777, on timeupdate',
        'report progress: b1 at 777, on timeupdate',
        'report stopped: b1 at 777, changing',
        'report start: b3 at 777',
        'report stopped: b3 at 777, stopped',
        'report stopped: b3 at 777, changing',
        'report start: b4 at 777',
        'report stopped: b4 at 777, stopped',
        'read for: audio,audio,audio,audio,audio,audio,audio,audio,audio'
    ]);
}

// ---- a list: the manager's own reads of the queue and of a player's data

// 12.4 asks its queue manager for the next entry (self._playQueueManager.getNextItemInfo: 3550 at an end, 3216 in
// nextTrack), so a suite that replaces that method decides what is next.
async function theManagersReadsOfTheQueue() {
    const t = setupList([AUDIO]);
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.since();
    let asked = 0;
    t.pm._playQueueManager.getNextItemInfo = () => { asked++; return null; };
    t.by.audio.unload();
    await turns();
    t.pm.nextTrack();
    await turns();
    pinned('a list: a replaced getNextItemInfo decides what is next, at an end and in nextTrack', t.since().concat(`asked ${asked} times`), [
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next nothing',
        'audio destroy',
        'pm playerchange: none, was audio',
        '(current: none; queue: empty at -1)',
        'asked 2 times'
    ]);
}
// getPlayerState (2181-2244) takes an item and a media source, else asks the manager's currentItem and
// currentMediaSource, which ask a player that can tell (734-758); the rate, the buffered ranges and the play method
// come through the manager too (2211, 2216, 2218).
async function thePlayersOwnData() {
    const t = setupList([AUDIO, ['teller', {
        priority: 5,
        currentItem: () => ({ Id: 'own-item', ServerId: 'srv1' }),
        currentMediaSource: () => ({ Id: 'own-source', RunTimeTicks: 70000000 }),
        playMethod: () => 'DirectStream'
    }]]);
    const brief = state => JSON.stringify([state.PlayState.PlayMethod, state.PlayState.PlaybackRate, state.NowPlayingItem, state.MediaSource], byId);
    const lines = [`a player that tells its own: ${brief(t.pm.getPlayerState(t.by.teller))}`,
        `an item and a source given: ${brief(t.pm.getPlayerState(t.by.audio, book('b9'), { Id: 's9', RunTimeTicks: 90000000 }))}`,
        `nothing loaded, nothing given: ${brief(t.pm.getPlayerState(t.by.audio))}`];
    t.pm.getPlaybackRate = () => 3;
    lines.push(`a wrapped getPlaybackRate: ${brief(t.pm.getPlayerState(t.by.audio))}`);
    pinned('a list: getPlayerState reads the item, the source, the play method and the rate through the manager', lines, [
        'a player that tells its own: ["DirectStream",1,"<own-item>","<own-source>"]',
        'an item and a source given: [null,1,"<b9>","<s9>"]',
        'nothing loaded, nothing given: [null,1,null,null]',
        'a wrapped getPlaybackRate: [null,3,null,null]'
    ]);
}

// ---- a list: the manager's other calls of its own methods

// 12.4 asks itself for the players (getAutomaticPlayers: instance.getPlayers(), 243), for a player's play method as it
// decides whether the player can seek (canPlayerSeek, 1703), for the item whose stream changes (changeStream, 1725)
// and for the queue's index in previousTrack (3241), so a wrapper on each sees the call, and what it returns decides.
// seekRelative reads the position with the inner getCurrentTicks (1681): a wrapper on pm.getCurrentTicks does not.
async function theManagersOtherCalls() {
    const t = setupList([['plain', { seekable: undefined }], ['hidden', { priority: -1 }]]);
    const seen = [];
    const watch = name => {
        const inner = t.pm[name];
        t.pm[name] = function () { seen.push(name); return inner.apply(this, arguments); };
    };
    // What a call asks of the watched methods before it returns
    const asks = act => {
        seen.length = 0;
        act();
        return seen.join();
    };
    const all = t.pm.getPlayers();
    t.pm.getPlayers = () => { seen.push('getPlayers'); return all.filter(p => p.name !== 'hidden'); };
    await t.pm.play({ items: [book('b1'), book('b2')], startIndex: 1 });
    await turns();
    pinned('a list: the player for an item is looked up in pm.getPlayers()', t.since().concat(seen.join()), [
        'plain getDeviceProfile b2',
        'plain play b2 DirectPlay from 0',
        'pm playerchange: plain, was none',
        'report start: b2 at 0',
        'plain playbackstart: b2',
        'pm playbackstart: plain, b2',
        '(current: plain; queue: b1,b2 at 1)',
        'getPlayers'
    ]);
    ['playMethod', 'getCurrentTicks', 'currentItem', 'getCurrentPlaylistIndex'].forEach(watch);
    // a media source with no length: whether it can seek is the player's to say, and this one has no seekable()
    pinned('a list: whether a player can seek asks pm.playMethod', [asks(() => t.pm.getPlayerState(t.by.plain, book('b0'), { Id: 's0' }))], [
        'playMethod,playMethod'
    ]);
    const relative = asks(() => t.pm.seekRelative(10000000));
    t.by.plain.seekable = () => false;
    const change = asks(() => t.pm.seek(20000000));
    await turns();
    const previous = asks(() => t.pm.previousTrack());
    await turns();
    pinned('a list: what seekRelative, a change of stream and previousTrack ask of the manager, before anything else runs',
        [`seekRelative: ${relative}`, `a change of stream: ${change}`, `previousTrack: ${previous}`], [
        'seekRelative: playMethod',
        'a change of stream: currentItem',
        'previousTrack: getCurrentPlaylistIndex'
    ]);
}

// ---- a list: nextTrack and previousTrack with no current player

// 12.4 reads the current player's media source first (getPreviousSource, 3187-3188, called at 3221 and 3247), which
// throws with no player: nothing is cancelled and no message is shown.
async function tracksWithNoCurrentPlayer() {
    const t = setupList([AUDIO]);
    await t.pm.play({ items: [book('b1'), book('b2'), video('v1')] });
    await turns();
    t.by.audio.unload();
    await turns();
    t.by.audio.unload();
    await turns();
    t.since();
    const threw = [thrown(() => t.pm.nextTrack()), thrown(() => t.pm.previousTrack())];
    await turns();
    pinned('a list: nextTrack and previousTrack with a queue and no current player', threw.concat(t.since()), [
        'player cannot be null',
        'player cannot be null',
        '(current: none; queue: b1,b2,v1 at 1)'
    ]);
}

// ---- a list: a listed player made current by its name

// setActivePlayer and trySetActivePlayer look a name up among the players (814-818, 835-839); a name none of them has
// is 'null player' (what is refused, below).
async function aListedPlayerByName() {
    const t = setupList([AUDIO, VIDEO]);
    t.pm.setActivePlayer('video');
    pinned('a list: setActivePlayer with the name of a listed player', t.since(), [
        'pm playerchange: video, was none',
        '(current: video; queue: empty at -1)'
    ]);
    t.pm.trySetActivePlayer('audio', { id: 'audio' });
    await turns();
    pinned('a list: trySetActivePlayer with the name of a listed player', t.since(), [
        'pm playerchange: audio, was video',
        '(current: audio; queue: empty at -1)'
    ]);
}

// ---- a list: the public methods

// Each method of the fake's header, from its 12.4 body, with the arguments given after its own: none, a player, or
// null. stop comes last. A stand-in's state, to see which player a call reached.
function listMethods(pm, ...player) {
    const c = (name, ...args) => called(pm, name, ...args, ...player);
    return [c('getPlayerState'), c('currentItem'), c('currentMediaSource'), c('playMethod'), c('duration'), c('getCurrentTicks'),
        c('currentTime'), c('isPlaying'), c('isPlayingMediaType', 'Audio'), c('isPlayingVideo'), c('isPlayingAudio'), c('paused'),
        c('pause'), c('unpause'), c('playPause'), c('setPlaybackRate', 1.5), c('getPlaybackRate'), c('increasePlaybackRate'),
        c('decreasePlaybackRate'), c('getSupportedPlaybackRates'), c('setVolume', 40), c('getVolume'), c('setMute', true),
        c('isMuted'), c('getBufferedRanges'), c('seek', 100000000), c('seekRelative', 100000000), c('seekPercent', 50),
        c('seekMs', 1000), called(pm, 'progress'), c('stop')];
}
const stateOf = p => `${p.name}: at ${p.ms} ms, volume ${p.volume}${p.muted ? ', muted' : ''}${p.isPaused ? ', paused' : ''}, rate ${p.rate}, ${p.src ? 'something' : 'nothing'} loaded`;
const after = t => t.since().concat(stateOf(t.by.audio), stateOf(t.by.video));
// The audio player current, 5 s into b1.
async function playing() {
    const t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.by.audio.ms = 5000;
    return t;
}
async function theListsMethods() {
    const none = setupList([AUDIO, VIDEO]);
    pinned('a list: the public methods with no current player', listMethods(none.pm), [
        'getPlayerState: throws "player cannot be null"',
        'currentItem: throws "player cannot be null"',
        'currentMediaSource: throws "player cannot be null"',
        'playMethod: throws "player cannot be null"',
        'duration: throws "player cannot be null"',
        'getCurrentTicks: throws "player cannot be null"',
        'currentTime: throws "player cannot be null"',
        'isPlaying: false',
        'isPlayingMediaType: false',
        'isPlayingVideo: false',
        'isPlayingAudio: false',
        'paused: undefined',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: null',
        'increasePlaybackRate: undefined',
        'decreasePlaybackRate: undefined',
        'getSupportedPlaybackRates: []',
        'setVolume: undefined',
        'getVolume: 1',
        'setMute: undefined',
        'isMuted: false',
        'getBufferedRanges: []',
        'seek: throws "player cannot be null"',
        'seekRelative: throws "player cannot be null"',
        'seekPercent: throws "player cannot be null"',
        'seekMs: throws "player cannot be null"',
        'progress: undefined',
        'stop: a promise'
    ]);
    pinned('a list: the public methods with no current player: nothing reaches a player or the server',
        after(none), [
        '(current: none; queue: empty at -1)',
        'audio: at 0 ms, volume 100, rate 1, nothing loaded',
        'video: at 0 ms, volume 100, rate 1, nothing loaded'
    ]);
    let t = await playing();
    pinned('a list: the public methods with a current player', listMethods(t.pm), [
        'getPlayerState: {"PlayState":{"VolumeLevel":100,"IsMuted":false,"IsPaused":false,"PositionTicks":50000000,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":"DirectPlay","PlaySessionId":"","MediaSourceId":"b1","CanSeek":true,"RepeatMode":"RepeatNone","ShuffleMode":"Sorted","MaxStreamingBitrate":140000000,"PlaybackStartTimeTicks":"<now>","SecondarySubtitleStreamIndex":-1,"PlaylistItemId":"<entry>"},"NowPlayingItem":"<b1>","MediaSource":"<b1>"}',
        'currentItem: throws "player cannot be null"',
        'currentMediaSource: throws "player cannot be null"',
        'playMethod: throws "player cannot be null"',
        'duration: 6000000000',
        'getCurrentTicks: throws "player cannot be null"',
        'currentTime: 5000',
        'isPlaying: true',
        'isPlayingMediaType: true',
        'isPlayingVideo: false',
        'isPlayingAudio: true',
        'paused: false',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: 1.5',
        'increasePlaybackRate: undefined',
        'decreasePlaybackRate: undefined',
        'getSupportedPlaybackRates: [{"id":0.5},{"id":1},{"id":1.5}]',
        'setVolume: undefined',
        'getVolume: 40',
        'setMute: undefined',
        'isMuted: true',
        'getBufferedRanges: []',
        'seek: undefined',
        'seekRelative: undefined',
        'seekPercent: undefined',
        'seekMs: undefined',
        'progress: undefined',
        'stop: a promise'
    ]);
    await turns();
    pinned('a list: the public methods with a current player: what they did', after(t), [
        'report progress: b1 at 50000000, paused, on pause',
        'report progress: b1 at 50000000, on unpause',
        'report progress: b1 at 50000000, paused, on pause',
        'report progress: b1 at 50000000, paused, on volumechange',
        'report progress: b1 at 50000000, paused, on volumechange',
        'pm asks the player to seek to 100000000',
        'audio currentTime(10000)',
        'pm asks the player to seek to 200000000',
        'audio currentTime(20000)',
        'pm asks the player to seek to 3000000000',
        'audio currentTime(300000)',
        'pm asks the player to seek to 10000000',
        'audio currentTime(1000)',
        'report progress: b1 at 10000000, paused, on timeupdate',
        'audio stop(true)',
        'report stopped: b1 at 10000000, paused, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next nothing',
        'audio destroy',
        'pm playerchange: none, was audio',
        'audio destroy',
        '(current: none; queue: empty at -1)',
        'audio: at 1000 ms, volume 40, muted, paused, rate 1, nothing loaded',
        'video: at 0 ms, volume 100, rate 1, nothing loaded'
    ]);
    t = await playing();
    pinned('a list: the public methods with another player given', listMethods(t.pm, t.by.video), [
        'getPlayerState: {"PlayState":{"VolumeLevel":100,"IsMuted":false,"IsPaused":false,"PositionTicks":0,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":null,"PlaySessionId":null,"RepeatMode":"RepeatNone","ShuffleMode":"Sorted","MaxStreamingBitrate":1500000,"PlaybackStartTimeTicks":null,"PlaylistItemId":"<entry>"},"MediaSource":null}',
        'currentItem: null',
        'currentMediaSource: null',
        'playMethod: null',
        'duration: 6000000000',
        'getCurrentTicks: 0',
        'currentTime: 0',
        'isPlaying: false',
        'isPlayingMediaType: false',
        'isPlayingVideo: false',
        'isPlayingAudio: false',
        'paused: false',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: 1.5',
        'increasePlaybackRate: undefined',
        'decreasePlaybackRate: undefined',
        'getSupportedPlaybackRates: [{"id":0.5},{"id":1},{"id":1.5}]',
        'setVolume: undefined',
        'getVolume: 40',
        'setMute: undefined',
        'isMuted: true',
        'getBufferedRanges: []',
        'seek: throws TypeError',
        'seekRelative: throws TypeError',
        'seekPercent: throws TypeError',
        'seekMs: throws TypeError',
        'progress: undefined',
        'stop: a promise'
    ]);
    await turns();
    pinned('a list: the public methods with another player given: what they did', after(t), [
        'report progress: b1 at 50000000, on timeupdate',
        'video stop(true)',
        'video destroy',
        '(current: audio; queue: b1 at 0)',
        'audio: at 5000 ms, volume 100, rate 1, something loaded',
        'video: at 0 ms, volume 40, muted, paused, rate 1, nothing loaded'
    ]);
    // A null given: the methods that write player || _currentPlayer fall back to the current player; those with a
    // default parameter reach none, but for seekPercent and seekMs, which go on to duration and seek (the fake's
    // header lists which is which)
    t = await playing();
    pinned('a list: the public methods with a null given', listMethods(t.pm, null), [
        'getPlayerState: {"PlayState":{"VolumeLevel":100,"IsMuted":false,"IsPaused":false,"PositionTicks":50000000,"PlaybackRate":1,"BufferedRanges":[],"PlayMethod":"DirectPlay","PlaySessionId":"","MediaSourceId":"b1","CanSeek":true,"RepeatMode":"RepeatNone","ShuffleMode":"Sorted","MaxStreamingBitrate":140000000,"PlaybackStartTimeTicks":"<now>","SecondarySubtitleStreamIndex":-1,"PlaylistItemId":"<entry>"},"NowPlayingItem":"<b1>","MediaSource":"<b1>"}',
        'currentItem: throws "player cannot be null"',
        'currentMediaSource: throws "player cannot be null"',
        'playMethod: throws "player cannot be null"',
        'duration: 6000000000',
        'getCurrentTicks: throws "player cannot be null"',
        'currentTime: throws "player cannot be null"',
        'isPlaying: true',
        'isPlayingMediaType: true',
        'isPlayingVideo: false',
        'isPlayingAudio: true',
        'paused: undefined',
        'pause: undefined',
        'unpause: undefined',
        'playPause: undefined',
        'setPlaybackRate: undefined',
        'getPlaybackRate: null',
        'increasePlaybackRate: undefined',
        'decreasePlaybackRate: undefined',
        'getSupportedPlaybackRates: [{"id":0.5},{"id":1},{"id":1.5}]',
        'setVolume: undefined',
        'getVolume: 40',
        'setMute: undefined',
        'isMuted: false',
        'getBufferedRanges: []',
        'seek: undefined',
        'seekRelative: undefined',
        'seekPercent: undefined',
        'seekMs: undefined',
        'progress: undefined',
        'stop: a promise'
    ]);
    await turns();
    pinned('a list: the public methods with a null given: what they did', after(t), [
        'report progress: b1 at 50000000, on volumechange',
        'pm asks the player to seek to 100000000',
        'audio currentTime(10000)',
        'pm asks the player to seek to 200000000',
        'audio currentTime(20000)',
        'pm asks the player to seek to 3000000000',
        'audio currentTime(300000)',
        'pm asks the player to seek to 10000000',
        'audio currentTime(1000)',
        'report progress: b1 at 10000000, on timeupdate',
        'audio stop(true)',
        'report stopped: b1 at 10000000, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next nothing',
        'audio destroy',
        'pm playerchange: none, was audio',
        'audio destroy',
        '(current: none; queue: empty at -1)',
        'audio: at 1000 ms, volume 40, rate 1, nothing loaded',
        'video: at 0 ms, volume 100, rate 1, nothing loaded'
    ]);
}

// ---- a list: seekPercent's arithmetic

// 12.4 divides the percent by 100 before it multiplies (4014-4015); the other order is a tick lower for some percents.
async function seekPercentsArithmetic() {
    const t = await playing();
    t.pm.seekPercent(2.3);
    check("a list: seekPercent(2.3) of ten minutes is 12.4's 138000000 ticks", t.pm.nativeSeeks.join() === '138000000', t.pm.nativeSeeks);
}

// ---- a list: physical volume control

// supportsPhysicalVolumeControl (50-52): on such a device setVolume leaves the player alone and getVolume answers 1
// (1183-1199). options.appHost says whether it is one.
async function physicalVolumeControl() {
    const t = setupList([AUDIO], { appHost: { supports: feature => feature === 'physicalvolumecontrol' } });
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.pm.setVolume(40);
    check('a list: physical volume control: setVolume leaves the player alone, getVolume answers 1',
        t.by.audio.volume === 100 && t.pm.getVolume() === 1, [t.by.audio.volume, t.pm.getVolume()]);
    const without = setupList([AUDIO], { appHost: { supports: () => false } });
    await without.pm.play({ items: [book('b1')] });
    await turns();
    without.pm.setVolume(40);
    check('a list: no physical volume control: the player\'s own volume',
        without.by.audio.volume === 40 && without.pm.getVolume() === 40, [without.by.audio.volume, without.pm.getVolume()]);
}

// ---- a list: what is refused

async function whatIsRefused() {
    const t = page();
    const a = t.add('a', { name: 'a', id: 'a' });
    const remote = { name: 'Chromecast', isLocalPlayer: false };
    const queueing = t.add('q', { name: 'ExoPlayer', id: 'q', getPlaylist: () => [] });
    const made = (second, options) => thrown(() => makePlaybackManager(t.window, second, options));
    pinned('a list: what the manager refuses as it is made', [
        made(a, { players: [] }),
        made(undefined, { players: [] }),
        made(null, { players: { a } }),
        made(null, { players: [], jellyfinPlayer: true }),
        made(null, { players: [], videoPlayer: { name: 'ExoPlayer' } }),
        made(null, { players: [], remotePlayers: [remote] }),
        made(null, { players: [a, remote] }),
        made(null, { players: [queueing] })
    ], [
        'with options.players the second argument must be null',
        'with options.players the second argument must be null',
        'options.players must be an array',
        'options.jellyfinPlayer cannot be used with options.players',
        'options.videoPlayer cannot be used with options.players',
        'options.remotePlayers cannot be used with options.players',
        "not modelled: another device's player (Chromecast)",
        'not modelled: a player that manages its own queue (ExoPlayer)'
    ]);
    check('a list: a list that is refused leaves its players as they were',
        a.isLocalPlayer === undefined && a.currentState === undefined && a._callbacks.error === undefined, [a.isLocalPlayer, Object.keys(a._callbacks)]);
    const pm = makePlaybackManager(t.window, null, { players: [a], errorDelay: 0 });
    const since = t.manage(pm);
    pinned('a list: the players it refuses later', [
        thrown(() => pm.attach(remote)),
        thrown(() => pm.attach(queueing)),
        thrown(() => pm.setActivePlayer(remote, { id: 'tv' })),
        thrown(() => pm.trySetActivePlayer(remote, { id: 'tv' })),
        thrown(() => pm.setActivePlayer('Chromecast', { id: 'tv' })),
        `players: ${pm.getPlayers().map(p => p.name).join()}`
    ].concat(since()), [
        "not modelled: another device's player (Chromecast)",
        'not modelled: a player that manages its own queue (ExoPlayer)',
        "not modelled: another device's player (Chromecast)",
        "not modelled: another device's player (Chromecast)",
        'null player',
        'players: a',
        '(current: none; queue: empty at -1)'
    ]);
    pinned('a list: a player that is not in the list cannot be made current', [
        thrown(() => pm.setActivePlayer({ name: 'exo', isLocalPlayer: true, getPlaylist: () => [] })),
        thrown(() => pm.setActivePlayer({ name: 'stray', isLocalPlayer: true })),
        thrown(() => pm.trySetActivePlayer({ name: 'stray' }, { id: 'stray' }))
    ].concat(since()), [
        'not modelled: a player that manages its own queue (exo)',
        'not modelled: a player that is not in the list (stray)',
        'not modelled: a player that is not in the list (stray)',
        '(current: none; queue: empty at -1)'
    ]);
    const byUrl = { Name: 'A radio', Url: 'http://radio/stream.mp3', MediaType: 'Audio' };
    const photo = { Id: 'ph1', Name: 'A photo', Type: 'Photo', MediaType: 'Photo', ServerId: 'srv1' };
    // (a play() that starts with a Book is its player's own, playOther 2289-2297: with none for it, 12.4's TypeError)
    pinned('a list: the items pm.play refuses', [
        await rejected(pm.play({ items: [byUrl] })),
        await rejected(pm.play({ items: [photo] })),
        await rejected(pm.play({ items: [book('b1'), photo] })),
        await rejected(pm.play({ items: [ebook] }))
    ].concat(since()), [
        'not modelled: an item without an Id',
        'not modelled: a Photo (ph1)',
        'not modelled: a Photo (ph1)',
        "Cannot read properties of undefined (reading 'play')",
        '(current: none; queue: empty at -1)'
    ]);
    // A Book that reaches a play through the queue, with no player for it: the current player stopped, the play
    // cancelled, ErrorPlayerNotFound (2651-2658)
    await pm.play({ items: [book('b1')] });
    await turns();
    since();
    await pm.queue({ items: [ebook] });
    pm.setCurrentPlaylistItem(ebook.PlaylistItemId);
    await turns();
    pinned('a list: a Book that reaches a play through the queue, with no player for it', since(), [
        'report progress: b1 at 0, on playlistitemadd',
        'a stop(true)',
        'a destroy',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: a, b1, next e1',
        'a destroy',
        'pm playerchange: none, was a',
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: b1,e1 at 0)'
    ]);
}

// ---- a list: a player that is not in the list, given to a method

// Every public method that takes a player in 12.4 (its signatures, by where the player goes: a list of its own, not
// the fake's table) refuses one that is not in the list, as setActivePlayer does, and nothing happens. The manager's
// other methods are pinned by name: a new one that takes a player belongs in both lists.
async function aPlayerNotInTheListGiven() {
    const t = setupList([AUDIO], { skips: true });
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.since();
    const stray = { name: 'stray', isLocalPlayer: true };
    const takesPlayer = [
        ['currentItem', 'currentMediaSource', 'playMethod', 'getPlaylist', 'isPlaying', 'isPlayingVideo', 'isPlayingAudio',
            'increasePlaybackRate', 'decreasePlaybackRate', 'getSupportedPlaybackRates', 'getPlaybackRate', 'getVolume',
            'isMuted', 'getBufferedRanges', 'getPlayerState', 'getCurrentTicks', 'currentTime', 'duration',
            'getCurrentPlaylistIndex', 'getRepeatMode', 'nextTrack', 'previousTrack', 'stop', 'paused', 'pause', 'unpause',
            'playPause', 'fastForward', 'rewind', 'audioTracks', 'subtitleTracks', 'getSubtitleStream', 'getAudioStreamIndex',
            'getSubtitleStreamIndex', 'getSecondarySubtitleStreamIndex', 'getMaxStreamingBitrate',
            'enableAutomaticBitrateDetection', 'playSessionId', 'playbackStartTime', 'getCurrentPlaylistItemId',
            'playerHasSecondarySubtitleSupport'],
        ['isPlayingMediaType', 'setPlaybackRate', 'setVolume', 'setMute', 'seek', 'seekRelative', 'seekPercent', 'seekMs',
            'setCurrentPlaylistItem', 'removeFromPlaylist', 'queue', 'queueNext', 'setRepeatMode',
            'setAudioStreamIndex', 'setSubtitleStreamIndex', 'setSecondarySubtitleStreamIndex', 'setMaxStreamingBitrate',
            'trackHasSecondarySubtitleSupport'],
        ['movePlaylistItem']];
    const refused = 'not modelled: a player that is not in the list (stray)';
    const answers = [];
    takesPlayer.forEach((names, at) => names.forEach(name => {
        const answer = thrown(() => t.pm[name](...[1, 0].slice(0, at), stray));
        if (answer !== refused) {
            answers.push(`${name}: ${answer}`);
        }
    }));
    const all = [].concat(...takesPlayer);
    answers.push(`${all.length - answers.length} methods: ${refused}`,
        'the other methods: ' + Object.keys(t.pm).filter(k => typeof t.pm[k] === 'function' && !all.includes(k)).join());
    const remote = { name: 'Chromecast', isLocalPlayer: false };
    const exo = { name: 'exo', isLocalPlayer: true, getPlaylist: () => Promise.resolve([]) };
    answers.push(`nextTrack(another device's): ${thrown(() => t.pm.nextTrack(remote))}`,
        `seek(ticks, another device's): ${thrown(() => t.pm.seek(5, remote))}`,
        `getPlaylist(one with its own queue): ${thrown(() => t.pm.getPlaylist(exo))}`,
        `pause(the listed player): ${thrown(() => t.pm.pause(t.by.audio))}`);
    await turns();
    pinned('a list: a player that is not in the list, given to a method, is refused', answers.concat(t.since()), [
        '60 methods: not modelled: a player that is not in the list (stray)',
        'the other methods: setActivePlayer,trySetActivePlayer,getPlayerInfo,hold,unhold,held,release,attach,jellyfinEnded,play,getCurrentPlayer,progress,getPlayers',
        "nextTrack(another device's): not modelled: another device's player (Chromecast)",
        "seek(ticks, another device's): not modelled: another device's player (Chromecast)",
        'getPlaylist(one with its own queue): not modelled: a player that manages its own queue (exo)',
        'pause(the listed player): nothing thrown',
        'report progress: b1 at 0, paused, on pause',
        '(current: audio; queue: b1,b2 at 0)'
    ]);
}

// ---- a list: a player that comes another way

// The list's players are those given as the manager is made and to pm.attach. One set as _currentPlayer directly is
// refused like one given to a method. One that a suite's own pm.getPlayers() adds is refused when it is the player
// for an item, before anything plays: a failed play, and at an item's end the ended player is destroyed and no longer
// current, as for an item the list does not model. One taken out of pm.getPlayers() (12.4's own array, 1030-1032) is
// still the list's: its events and the calls for it work, and it only gets no more items.
async function aPlayerFromElsewhere() {
    let t = setupList([AUDIO]);
    await t.pm.play({ items: [book('b1'), book('b2')] });
    await turns();
    t.since();
    const stray = { name: 'stray', isLocalPlayer: true };
    const set = thrown(() => { t.pm._currentPlayer = stray; });
    t.by.audio.unload();
    await turns();
    pinned('a list: a player that is not in the list, set as _currentPlayer', [set].concat(t.since()), [
        'not modelled: a player that is not in the list (stray)',
        'report stopped: b1 at 0, stopped',
        'audio playbackstop: b1',
        'pm playbackstop: audio, b1, next b2',
        'audio stop(false)',
        'audio getDeviceProfile b2',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: audio, b1, next b2',
        'audio play b2 DirectPlay from 0',
        'report start: b2 at 0',
        'audio playbackstart: b2',
        'pm playbackstart: audio, b2',
        '(current: audio; queue: b1,b2 at 1)'
    ]);
    // Set before any player has been current (the header's refusal row). A listed player set with nothing loaded: a
    // play over it throws in onPlaybackChanging (currentItem(activePlayer).ServerId, 3617), as in 12.4.
    const fresh = [];
    t = setupList([AUDIO, VIDEO]);
    t.pm._currentPlayer = stray;
    fresh.push(`a stray set: ${thrown(() => t.pm.getCurrentPlayer())}; then ${t.pm.getCurrentPlayer()}`);
    t = setupList([AUDIO, VIDEO]);
    t.pm._currentPlayer = t.by.audio;
    fresh.push(`audio set: current ${t.pm.getCurrentPlayer().name}`);
    await t.pm.play({ items: [video('v1')] });
    await turns();
    const field = () => (t.pm._currentPlayer ? t.pm._currentPlayer.name : t.pm._currentPlayer);
    fresh.push(...t.since(), JSON.stringify(t.pm.failedPlays), `the field: ${field()}`);
    t = setupList([AUDIO, VIDEO]);
    t.pm._currentPlayer = null;
    await t.pm.play({ items: [book('b1')] });
    await turns();
    fresh.push(`null set, then a play: the field ${field()}, current ${t.pm.getCurrentPlayer().name}`);
    // set as the play's device profile is asked: after the manager's last read before it makes audio current
    t = setupList([AUDIO, VIDEO]);
    const profile = t.by.audio.getDeviceProfile;
    t.by.audio.getDeviceProfile = function () {
        t.pm._currentPlayer = t.by.video;
        return profile.apply(this, arguments);
    };
    t.since();
    await t.pm.play({ items: [book('b1')] });
    await turns();
    fresh.push(`video set as the profile is asked: the field ${field()}, current ${t.pm.getCurrentPlayer().name}`,
        ...t.since().filter(line => line.includes('playerchange')));
    // set as a play waits, before it looks for its player: read there, whatever a suite made of pm.getPlayers()
    for (const ownList of [false, true]) {
        t = setupList([AUDIO, VIDEO]);
        if (ownList) {
            t.pm.getPlayers = () => t.players;
        }
        const playing = t.pm.play({ items: [video('v1')] });
        t.pm._currentPlayer = t.by.audio;
        await playing;
        await turns();
        const how = ownList ? ', getPlayers replaced' : '';
        fresh.push(`audio set as a play waits${how}: ${JSON.stringify(t.pm.failedPlays)}`);
    }
    // a wrapper on getPlayerState that clears the current player, as a play over a playing item reads its state: the
    // item is read of the active player (3617), which is stopped, and the new item plays
    t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    const state = t.pm.getPlayerState;
    t.pm.getPlayerState = function () {
        t.pm.getPlayerState = state; // once
        const answer = state.apply(this, arguments);
        t.pm._currentPlayer = null;
        return answer;
    };
    await t.pm.play({ items: [video('v1')] });
    await turns();
    fresh.push('-- cleared as a play reads the state', ...t.since(), JSON.stringify(t.pm.failedPlays));
    pinned('a list: _currentPlayer set before any player has been current', fresh, [
        'a stray set: not modelled: a player that is not in the list (stray); then null',
        'audio set: current audio',
        'a play fails inside playInternal: v1',
        '(current: audio; queue: empty at -1)',
        '[{"itemId":"v1","error":"Cannot read properties of null (reading \'ServerId\')"}]',
        'the field: audio',
        'null set, then a play: the field audio, current audio',
        'video set as the profile is asked: the field audio, current audio',
        'pm playerchange: audio, was video',
        'audio set as a play waits: [{"itemId":"v1","error":"Cannot read properties of null (reading \'ServerId\')"}]',
        'audio set as a play waits, getPlayers replaced: [{"itemId":"v1","error":"Cannot read properties of null (reading \'ServerId\')"}]',
        '-- cleared as a play reads the state',
        'audio stop(true)',
        'audio destroy',
        'video getDeviceProfile v1',
        'report stopped: b1 at 0, changing',
        'pm playbackstop: audio, b1, next v1',
        'video play v1 DirectPlay from 0',
        'pm playerchange: video, was none',
        'report start: v1 at 0',
        'video playbackstart: v1',
        'pm playbackstart: video, v1',
        '(current: video; queue: v1 at 0)',
        '[]'
    ]);
    t = setupList([VIDEO]);
    const extra = t.add('extra', { name: 'extra', id: 'extra', isLocalPlayer: true });
    t.pm.getPlayers = () => t.players.concat(extra);
    await t.pm.play({ items: [video('v1'), book('b1')] });
    await turns();
    t.since();
    await t.pm.play({ items: [book('b2')] });
    await turns();
    const played = t.since();
    t.by.video.unload();
    await turns();
    pinned("a list: a player a suite's own getPlayers() adds, for a play and at an item's end",
        played.concat('-- an item ends', t.since(), JSON.stringify(t.pm.failedPlays)), [
        'a play fails inside playInternal: b2',
        '(current: video; queue: v1,b1 at 0)',
        '-- an item ends',
        'report stopped: v1 at 0, stopped',
        'video playbackstop: v1',
        'pm playbackstop: video, v1, next b1',
        'a play fails inside playInternal: b1',
        'video destroy',
        'pm playerchange: none, was video',
        '(current: none; queue: v1,b1 at 0)',
        '[{"itemId":"b2","error":"not modelled: a player that is not in the list (extra)"},{"itemId":"b1","error":"not modelled: a player that is not in the list (extra)"}]'
    ]);
    t = setupList([AUDIO, VIDEO]);
    await t.pm.play({ items: [book('b1')] });
    await turns();
    t.since();
    t.pm.getPlayers().splice(0, 1);
    t.pm.progress();
    t.pm.pause(t.by.audio);
    await t.pm.play({ items: [book('b2')] });
    await turns();
    pinned('a list: a player taken out of getPlayers() as it plays', t.since(), [
        'report progress: b1 at 0, on timeupdate',
        'report progress: b1 at 0, paused, on pause',
        'audio stop(true)',
        'audio destroy',
        'report stopped: b1 at 0, paused, changing',
        'pm playbackstop: audio, b1, next b2',
        'audio destroy',
        'pm playerchange: none, was audio',
        'pm playbackcancelled',
        'message ErrorPlayerNotFound',
        '(current: none; queue: b1 at 0)'
    ]);
}

// ---- a list: a player listed twice

// A player in the list twice would hear each of its events twice: refused as the manager is made, and by pm.attach.
async function aPlayerListedTwice() {
    const t = page();
    const a = t.add('a', { name: 'a', id: 'a' });
    const pm = makePlaybackManager(t.window, null, { players: [a], errorDelay: 0 });
    pinned('a list: a player cannot be listed twice', [
        thrown(() => makePlaybackManager(t.window, null, { players: [a, a] })),
        thrown(() => pm.attach(a)),
        `players: ${pm.getPlayers().map(p => p.name).join()}`
    ], [
        'not modelled: a player listed twice (a)',
        'not modelled: a player listed twice (a)',
        'players: a'
    ]);
}

// ---- a list: a video item in the fake server

// The server answers a Video as a video: a DirectPlayProfiles entry of Type Video that takes its container and both
// codecs plays it direct, from Videos/ (12.4's playbackmanager.js 2900-2901); otherwise the profile's Video transcoding
// profile, from /videos/ (StreamInfo.cs 885-909: master.m3u8 for HLS, stream.<container> else), or the fake's own ts,
// h264 and aac over HLS when it has none. Its mime type is getMimeType's (183-216), or HLS's for an HLS transcode
// (2907-2908). An audio item under the same profile is answered as before.
const VIDEO_PROFILE = {
    DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' },
        { Type: 'Audio', Container: 'm4b', AudioCodec: 'aac' }],
    TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'hls' },
        { Type: 'Audio', Context: 'Streaming', Container: 'mp3', AudioCodec: 'mp3', Protocol: 'http' }]
};
async function aVideoInTheServer() {
    const played = async (item, profile, startPositionTicks) => {
        const t = setupList([AUDIO, VIDEO], { answer: null });
        t.by.video.getDeviceProfile = t.by.audio.getDeviceProfile = () => t.window.Promise.resolve(profile);
        await t.pm.play({ items: [item], startPositionTicks });
        await turns();
        const info = t.pm.streamInfos[0] || {}, source = info.mediaSource || {};
        return [info.url, info.mimeType, info.playMethod, String(info.transcodingOffsetTicks),
            JSON.stringify(source.MediaStreams), String(source.DefaultAudioStreamIndex)];
    };
    pinned('a list: a video the profile takes, played direct from Videos/', await played(video('v1'), VIDEO_PROFILE), [
        'http://srv/Videos/v1/stream.mp4?Static=true&mediaSourceId=v1&deviceId=dev1&ApiKey=token&Tag=etagv1',
        'video/mp4',
        'DirectPlay',
        '0',
        '[{"Type":"Video","Codec":"h264","Index":0},{"Type":"Audio","Codec":"aac","Index":1}]',
        '1'
    ]);
    pinned('a list: a video the profile does not take (mkv, hevc), transcoded over HLS from /videos/',
        await played(Object.assign(video('v2'), { Container: 'mkv', VideoCodec: 'hevc' }), VIDEO_PROFILE, 300000000), [
            'http://srv/videos/v2/master.m3u8?DeviceId=dev1&MediaSourceId=v2&PlaySessionId=ps1&api_key=token&AudioCodec=aac'
                + '&VideoCodec=h264&TranscodingContainer=ts&TranscodingProtocol=hls&StartTimeTicks=300000000&AudioStreamIndex=1&TranscodeReasons=ContainerNotSupported',
            'application/x-mpegURL',
            'Transcode',
            '0',
            '[{"Type":"Video","Codec":"hevc","Index":0},{"Type":"Audio","Codec":"aac","Index":1}]',
            '1'
        ]);
    const progressive = { DirectPlayProfiles: [], TranscodingProfiles: [{ Type: 'Video', Context: 'Streaming', Container: 'mkv', VideoCodec: 'hevc', AudioCodec: 'opus', Protocol: 'http' }] };
    pinned('a list: a video transcoded over http: stream.<container> from /videos/, its mime type getMimeType\'s, the offset the start',
        await played(video('v3'), progressive, 300000000), [
            'http://srv/videos/v3/stream.mkv?DeviceId=dev1&MediaSourceId=v3&PlaySessionId=ps1&api_key=token&AudioCodec=opus'
                + '&VideoCodec=hevc&TranscodingContainer=mkv&TranscodingProtocol=http&StartTimeTicks=300000000&AudioStreamIndex=1&TranscodeReasons=ContainerNotSupported',
            'video/x-matroska',
            'Transcode',
            '300000000',
            '[{"Type":"Video","Codec":"h264","Index":0},{"Type":"Audio","Codec":"aac","Index":1}]',
            '1'
        ]);
    pinned('a list: a video under a profile with no Video transcoding profile: ts, h264 and aac over HLS',
        (await played(Object.assign(video('v4'), { Container: 'avi' }), PROFILE))[0], 'http://srv/videos/v4/master.m3u8?DeviceId=dev1&MediaSourceId=v4'
            + '&PlaySessionId=ps1&api_key=token&AudioCodec=aac&VideoCodec=h264&TranscodingContainer=ts&TranscodingProtocol=hls&StartTimeTicks=0&AudioStreamIndex=1'
            + '&TranscodeReasons=ContainerNotSupported');
    pinned('a list: a book under the video profile, answered as before (a play\'s pin)', await played(book('b1'), VIDEO_PROFILE), [
        'http://srv/Audio/b1/stream.m4b?Static=true&mediaSourceId=b1&deviceId=dev1&ApiKey=token&Tag=etagb1',
        'audio/m4b',
        'DirectPlay',
        '0',
        '[{"Type":"Audio","Codec":"aac","Index":0}]',
        'undefined' // the server names no track of an audio item (StreamBuilder.cs 78-225)
    ]);
}

// ---- named gates: each gate held and let go

// A held gate's round trip waits for pm.release; the steps after it wait with it. The plays (pin play ...) show where a
// play is. items, precheck and playbackInfo are the three round trips of a play by ids before player.play; user comes
// at an end, before the next item; changeInfo and stopEncoding are a change of stream's two (theWaitsOfAPlay counts them).
async function eachGateHeldAndLetGo() {
    const plays = t => t.since().filter(l => / play /.test(l));
    const t = setup({ hold: ['items', 'precheck', 'playbackInfo'], library: { b1: book('b1'), b2: book('b2') } });
    const played = t.pm.play({ ids: ['b1', 'b2'] });
    const at = [];
    for (const name of ['items', 'precheck', 'playbackInfo']) {
        await turns();
        at.push(name + ' ' + ['items', 'precheck', 'playbackInfo'].map(n => t.pm.held(n)).join('') + ' ' + plays(t).length);
        t.pm.release(name);
    }
    await turns();
    await played;
    pinned('gates: a play waits at items, then precheck, then playbackInfo, and plays once all three are let go', [at, plays(t)], [
        ['items 100 0', 'precheck 010 0', 'playbackInfo 001 0'], ['pin play b1 DirectPlay from 0']
    ]);
    t.pm.hold('user');
    t.player.ms = 600000;
    t.player.unload();
    await turns();
    const ended = [t.pm.held('user'), plays(t)];
    ['items', 'precheck', 'playbackInfo'].forEach(t.pm.unhold);
    t.pm.release('user');
    await turns();
    pinned('gates: at an end, the next item waits at user; let go, it plays', [ended, plays(t)], [[1, []], ['pin play b2 DirectPlay from 0']]);
    const c = setup({ hold: ['changeInfo', 'stopEncoding'] });
    c.player.canSeek = false;
    await c.pm.play({ items: [flac('f1')] });
    await turns();
    c.since();
    c.pm.seek(1200000000);
    const steps = [];
    for (const name of ['changeInfo', 'stopEncoding']) {
        await turns();
        steps.push(name + ' ' + c.pm.held('changeInfo') + c.pm.held('stopEncoding') + ' ' + plays(c).length);
        c.pm.release(name);
    }
    await turns();
    pinned('gates: a change of stream waits at changeInfo, then stopEncoding, then plays', [steps, plays(c)], [
        ['changeInfo 10 0', 'stopEncoding 01 0'], ['pin play f1 Transcode from 1200000000']
    ]);
}

// ---- named gates: two steps of one gate

// pm.release lets the oldest waiting step go: two plays held at items go on in the order they came.
async function twoStepsOfOneGate() {
    const t = setup({ hold: ['items'], library: { b1: book('b1'), b2: book('b2') } });
    t.pm.play({ ids: ['b1'] });
    t.pm.play({ ids: ['b2'] });
    await turns();
    const both = t.pm.held('items');
    t.pm.release('items');
    await turns();
    const first = t.since().filter(l => / play /.test(l));
    t.pm.release('items');
    await turns();
    pinned('gates: two steps of one gate, let go oldest first', [both, first, t.since().filter(l => / play /.test(l)), t.pm.held('items')], [
        2, ['pin play b1 DirectPlay from 0'], ['pin play b2 DirectPlay from 0'], 0
    ]);
}

// ---- named gates: a release with nothing waiting

async function aReleaseWithNothingWaiting() {
    const t = setup();
    t.pm.hold('items');
    pinned('gates: a release with nothing waiting throws', thrown(() => t.pm.release('items')), 'nothing waits at items');
}

// ---- named gates: a failed step

// pm.release(name, error): items rejects the promise pm.play returned; playbackInfo goes on to onPlaybackRejection
// (2409-2410: the play cancelled, ErrorDefault shown). The other gates refuse an error: 12.4 handles none there.
async function aFailedStep() {
    const t = setup({ hold: ['items'], library: { b1: book('b1') } });
    const play = t.pm.play({ ids: ['b1'] });
    await turns();
    t.pm.release('items', new Error('no items'));
    const items = await rejected(play);
    const t2 = setup({ hold: ['playbackInfo'] });
    t2.pm.play({ items: [book('b1')] });
    await turns();
    t2.pm.release('playbackInfo', new Error('no PlaybackInfo'));
    await turns();
    const others = ['precheck', 'user', 'changeInfo', 'stopEncoding'].map(name => thrown(() => t2.pm.release(name, new Error('x'))));
    pinned('gates: a failed items rejects pm.play; a failed playbackInfo cancels the play; the others are not modelled', [
        items, t2.since(), t2.pm.messages.slice(), t2.pm.failedPlays.map(f => f.error), others
    ], [
        'no items', ['pin getDeviceProfile b1', 'pm playbackcancelled', 'message ErrorDefault', 'a play fails inside playInternal: b1',
            '(current: none; queue: empty at -1)'], ['ErrorDefault'], ['no PlaybackInfo'],
        ['a failed precheck is not modelled', 'a failed user is not modelled', 'a failed changeInfo is not modelled',
            'a failed stopEncoding is not modelled']
    ]);
}

// ---- named gates: the names

async function theGatesNames() {
    const t = setup({ library: { b1: book('b1') } });
    pinned('gates: an unknown name throws, in options.hold and in each method', [
        thrown(() => makePlaybackManager(t.window, null, { hold: ['nope'] })),
        thrown(() => t.pm.hold('nope')), thrown(() => t.pm.unhold('nope')), thrown(() => t.pm.held('nope')),
        thrown(() => t.pm.release('nope'))
    ], ['no gate named nope', 'no gate named nope', 'no gate named nope', 'no gate named nope', 'no gate named nope']);
    t.pm.hold('items');
    t.pm.unhold('items');
    await t.pm.play({ ids: ['b1'] });
    await turns();
    pinned('gates: a gate no longer held lets a new step go on its timer', [t.pm.held('items'), t.since().filter(l => / play /.test(l))], [
        0, ['pin play b1 DirectPlay from 0']
    ]);
}

// ---- the run

const SECTIONS = [aPlay, tracksWithoutAList, aStop, aQueueOfTwo, aPlayOverAPlayingItem, aSeekThePlayerDoes, aSeekThatChangesTheStream, aPlayThatFails,
    anItemThePlayerDoesNotTake, aNextItemThePlayerDoesNotTake, methodsWithNoCurrentPlayer, theWaitsOfAPlay, aPlayerAttachedLater,
    aReplacedPlayersEvents, aPlayerReplacedInAHandler,
    jellyfinsOwnPlayer, theVideoPlayer,
    theOrderByPriority, thePlayerForAnItem, fromOnePlayerToAnother, aQueueAcrossTwoPlayers, aNextItemNobodyTakes, aNextItemNotModelled,
    aFirstItemNobodyTakes,
    aPlayRejectedOnItsWay, aListedPlayersErrors, aStopFromAPlayerNotCurrent, theProgressTick, aChangeToTheQueue, theManagersOwnReads, theManagersReadsOfTheQueue, thePlayersOwnData, theManagersOtherCalls,
    tracksWithNoCurrentPlayer, aListedPlayerByName, theListsMethods, seekPercentsArithmetic, physicalVolumeControl, whatIsRefused,
    aPlayerNotInTheListGiven, aPlayerFromElsewhere, aPlayerListedTwice, aVideoInTheServer,
    eachGateHeldAndLetGo, twoStepsOfOneGate, aReleaseWithNothingWaiting, aFailedStep, theGatesNames];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
