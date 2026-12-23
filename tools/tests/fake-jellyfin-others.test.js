'use strict';
// tools/fake-jellyfin.js with a list of players: the ones playbackManager keeps no queue of, held to jellyfin-web 12.4's
// playbackmanager.js (cited by line). They are a local player with a queue of its own (getPlaylist: ExoPlayer in the
// Android app) and another device's (isLocalPlayer false: a Chromecast, another session). Each section plays a scenario
// and compares what happened with lines written here, read against those lines.
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin-others.test.js
// FAKE_JELLYFIN=<file>: another copy of the fake (a broken one, to see a test fail on it).
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, thrown, items, a player that keeps its queue here, one that doesn't, the page)
//   A queue of its own: a play, its items handed over; songs, with the address each plays from; one over a playing item;
//   reached through the queue; the item it says it started and stopped; one with less to say
//   Another device: made current and left; pairing; what plays here goes on there; a play while it is current
//   Both: the calls handed on; Add to queue and Play next; stop and seek; its own state, volume and tracks
//   A player whose queue the manager keeps: its reports carry the queue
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
const pinned = (name, got, expected) => check(name, JSON.stringify(got) === JSON.stringify(expected), got);
const thrown = fn => {
    try {
        fn();
        return 'nothing thrown';
    } catch (e) {
        return `${e.name}: ${e.message}`;
    }
};
const ids = items => items.map(i => i.Id).join();

const song = (id, more) => Object.assign({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' }, more);
const film = (id, more) => Object.assign({ Id: id, Name: 'Film ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' }, more);
const PROFILE = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }, { Type: 'Video', Container: 'mp4' }], TranscodingProfiles: [] };
const TV = { id: 'tv', deviceName: 'TV', supportedCommands: [] };

// A player as playbackManager sees one: it says in the page's trace what it is asked to do.
function local(t, name, type) {
    const p = {
        name, id: name, ms: 0, volume100: 100, isPaused: false,
        canPlayMediaType: m => m === type,
        getDeviceProfile: () => t.window.Promise.resolve(PROFILE),
        play() { t.said(name, 'play'); return t.window.Promise.resolve(); },
        stop(destroyPlayer) {
            t.said(name, `stop(${destroyPlayer})`);
            t.Events.trigger(p, 'stopped');
            return t.window.Promise.resolve();
        },
        destroy() { t.said(name, 'destroy'); },
        currentSrc: () => 'src', currentTime: () => p.ms, duration: () => 600000, seekable: () => true, paused: () => p.isPaused,
        getVolume: () => p.volume100, setVolume(v) { p.volume100 = v; }, isMuted: () => false, supports: () => true
    };
    return p;
}
// The calls the manager hands on, each with what it is given; each answers '<its name> of <the player>'.
const HANDED_ON = ['getCurrentPlaylistIndex', 'getCurrentPlaylistItemId', 'nextTrack', 'previousTrack', 'getAudioStreamIndex',
    'getSubtitleStreamIndex', 'setCurrentPlaylistItem', 'setAudioStreamIndex', 'setSubtitleStreamIndex', 'movePlaylistItem',
    'getRepeatMode', 'getQueueShuffleMode', 'setRepeatMode', 'removeFromPlaylist'];
function answersItself(t, p) {
    HANDED_ON.forEach(call => {
        p[call] = (...args) => {
            t.said(p.name, `${call}(${args.map(a => JSON.stringify(a)).join(', ')})`);
            return `${call} of ${p.name}`;
        };
    });
    return p;
}
// A local player with a queue of its own; its play is given the items.
function exo(t) {
    const p = local(t, 'exo', 'Video');
    p.items = [];
    p.play = o => {
        p.asked = o;
        p.items = o.items;
        t.said('exo', `play ${ids(o.items)} from ${o.startIndex} at ${o.startPositionTicks}`);
        return t.window.Promise.resolve();
    };
    p.getPlaylist = () => t.window.Promise.resolve(p.items);
    p.getPlaylistSync = () => p.items;
    return answersItself(t, p);
}
// Another device's player.
function cast(t) {
    const p = answersItself(t, local(t, 'cast', 'Audio'));
    delete p.getDeviceProfile;
    return Object.assign(p, {
        isLocalPlayer: false,
        canPlayMediaType: m => { t.said('cast', 'canPlayMediaType ' + m); return true; },
        play(o) {
            t.said('cast', `play ${o.ids || ids(o.items)} from ${o.startIndex} at ${o.startPositionTicks}`);
            return t.window.Promise.resolve('sent');
        },
        getPlaylist: () => t.window.Promise.resolve([{ Id: 'on the TV' }])
    });
}

// A page with a list of players: an audio player whose queue the manager keeps, exo and the cast. The trace holds what
// they say, the manager's events and the reports, in order.
function page(options) {
    const window = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' }).window;
    const Events = eventsOf(window), trace = [];
    const t = { window, Events, said: (who, what) => trace.push(`${who} ${what}`) };
    t.audio = local(t, 'audio', 'Audio');
    t.exo = exo(t);
    t.cast = cast(t);
    const pm = t.pm = makePlaybackManager(window, null, Object.assign({ players: [t.audio, t.exo, t.cast], errorDelay: 0 }, options));
    const named = p => (p ? p.name : 'none');
    Events.on(pm, 'playerchange', (e, p, target, was) => t.said('pm', `playerchange: ${named(p)}, was ${named(was)}`));
    Events.on(pm, 'playbackstart', (e, p, state) => t.said('pm', `playbackstart: ${named(p)}, ${(state.NowPlayingItem || {}).Id}`));
    Events.on(pm, 'playbackstop', (e, info) => t.said('pm', `playbackstop: ${named(info.player)}, next ${(info.nextItem || {}).Id || 'nothing'}`));
    ['pairing', 'paired', 'pairerror', 'playbackcancelled'].forEach(name => Events.on(pm, name, () => t.said('pm', name)));
    const push = pm.reports.push;
    pm.reports.push = r => {
        t.said('report', `${r.kind}: ${r.ItemId} at ${r.PositionTicks}${r.event ? ', on ' + r.event : ''}, queue ${r.NowPlayingQueue ? ids(r.NowPlayingQueue) : 'left out'}`);
        return push.call(pm.reports, r);
    };
    t.current = () => named(pm.getCurrentPlayer());
    t.since = () => trace.splice(0);
    t.play = async (items, more) => {
        await pm.play(Object.assign({ items }, more));
        await turns();
    };
    return t;
}

// ---- a queue of its own: a play, its items handed over

// sendPlaybackListToPlayer (2493-2506), reached at 2714-2716 (enableLocalPlaylistManagement, 42-48: not with
// getPlaylist): the player is given the items and plays them. The manager sets no queue, makes nobody current and
// reports nothing (12.4's own players never come this way, and ExoPlayer says nothing of its own: 'itemstarted' below).
async function itsItemsHandedOver() {
    const t = page();
    await t.play([film('f1'), film('f2'), film('f3')], { startIndex: 1, startPositionTicks: 70, mediaSourceId: 'v', audioStreamIndex: 2, subtitleStreamIndex: 3 });
    pinned('own queue: a play is handed over, the items and all', [t.since(), t.exo.asked.mediaSourceId, t.exo.asked.audioStreamIndex, t.exo.asked.subtitleStreamIndex,
        Object.keys(t.exo.asked).join()],
    [['exo play f1,f2,f3 from 1 at 70'], 'v', 2, 3, 'items,startPositionTicks,mediaSourceId,audioStreamIndex,subtitleStreamIndex,startIndex']);
    pinned('own queue: ...nobody current, no queue, the server not asked', [t.current(), t.pm.playlist.length, t.pm.playbackInfos.length], ['none', 0, 0]);
    pinned("own queue: a film's item gets no address", t.exo.asked.items[0].PresetMediaSource, undefined);
    pinned('own queue: getPlaylist asks the player at once, if it can answer so, else waits for it', [
        ids(await t.pm.getPlaylist(t.exo)), (delete t.exo.getPlaylistSync, ids(await t.pm.getPlaylist(t.exo)))], ['f1,f2,f3', 'f1,f2,f3']);
    t.pm.setActivePlayer(t.exo);
    pinned('own queue: ...the current one when none is named', ids(await t.pm.getPlaylist()), 'f1,f2,f3');
}

// ---- a queue of its own: songs, with the address each plays from

// setStreamUrls (401-417, 358-399): each Audio item gets its universal address (PresetMediaSource), from the start
// position for the first.
async function songsGetTheirAddress() {
    const shown = [];
    const t = page({ players: [], loading: { show: () => shown.push('show'), hide: () => shown.push('hide') } });
    t.exo.canPlayMediaType = () => true;
    t.exo.play = o => { t.exo.asked = o; shown.push('play'); return t.window.Promise.resolve(); };
    t.pm.attach(t.exo);
    await t.play([song('s1'), song('s2'), film('f1')], { startPositionTicks: 50 });
    const at = t.exo.asked.items.map(i => (i.PresetMediaSource ? new URL(i.PresetMediaSource.StreamUrl) : null));
    pinned('own queue: songs handed over with their universal address, the start position on the first alone',
        at.map(u => (u ? [u.pathname, u.searchParams.get('StartTimeTicks')] : null)), [['/Audio/s1/universal', '50'], ['/Audio/s2/universal', '0'], null]);
    pinned('own queue: the spinner is hidden before the player is asked (2495)', shown.slice(shown.lastIndexOf('show')).slice(0, 3), ['show', 'hide', 'play']);
}

// ---- a queue of its own: a play over a playing item

// onPlaybackChanging (3614-3650) stops the active player with true (3631); its stop is reported (3639, a player whose
// queue the manager keeps). The stopped player stays current: nothing replaces it.
async function overAPlayingItem() {
    const t = page();
    await t.play([song('s1')]);
    t.since();
    await t.play([film('f1')]);
    pinned('own queue: a play over a song', t.since().concat(t.current()), [
        'audio stop(true)',
        'report stopped: s1 at 0, queue s1',
        'pm playbackstop: audio, next f1',
        'exo play f1 from 0 at 0',
        'audio'
    ]);
}

// ---- a queue of its own: reached through the queue

// playWithIntros gives the play its items (2365-2367); an entry the queue goes on to has none: sendPlaybackListToPlayer
// reads its length (setStreamUrls, 402), a TypeError, and the play is cancelled (2409-2410, 2436-2452).
async function reachedThroughTheQueue() {
    const t = page();
    const s1 = song('s1');
    await t.play([s1, film('f1')]);
    pinned('own queue: the items a play brings are gone once another player takes it (2719)', s1.playOptions.items, null);
    t.since();
    t.pm.nextTrack();
    await turns();
    pinned("own queue: the queue's next item is a film: the player is given none, the play cancelled", t.since().concat(t.current(), t.pm.messages), [
        'audio stop(true)',
        'report stopped: s1 at 0, queue s1,f1',
        'pm playbackstop: audio, next f1',
        'audio destroy',
        'pm playerchange: none, was audio',
        'pm playbackcancelled',
        'none',
        'ErrorDefault'
    ]);
}

// ---- a queue of its own: the item it says it started and stopped

// bindToPlayer listens to 'itemstarted' and 'itemstopped' of such a player instead of its 'stopped' and 'error'
// (3745-3746, 3652-3657): onPlaybackStartedFromSelfManagingPlayer (3403-3432) makes it current and reports the start,
// onPlaybackStoppedFromSelfManagingPlayer (3434-3475) the stop, at the position given; it is destroyed and left only
// when no next item is its own (3468-3474).
async function theItemItStarted() {
    const t = page();
    const [f1, f2] = [film('f1'), film('f2', { playOptions: { fullscreen: false, isFirstItem: true } })];
    const states = [];
    t.Events.on(t.exo, 'playbackstart', (e, state) => states.push([state.IsFirstItem, state.IsFullscreen]));
    t.Events.on(t.exo, 'playbackstop', (e, state) => states.push([state.NextMediaType, state.NextItem && state.NextItem.Id, state.PlayState.PositionTicks]));
    t.exo.items = [f1, f2];
    t.exo.ms = 3;
    t.Events.trigger(t.exo, 'itemstarted', [f1, { Id: 'f1' }]);
    pinned("own queue: 'itemstarted'", t.since().concat(t.current()), [
        'pm playerchange: exo, was none',
        'exo getRepeatMode()', 'exo getQueueShuffleMode()', 'exo getSubtitleStreamIndex()', 'exo getAudioStreamIndex()', 'exo getCurrentPlaylistItemId()', // its state
        'report start: f1 at 30000, queue f1,f2',
        'pm playbackstart: exo, f1',
        'exo'
    ]);
    t.Events.trigger(t.exo, 'stopped');
    t.Events.trigger(t.exo, 'error', [{ type: 'NETWORK_ERROR' }]);
    await turns();
    pinned("own queue: its 'stopped' and 'error' are not the manager's to hear", t.since().concat(t.pm.errors), []);
    const stopped = async info => {
        t.Events.trigger(t.exo, 'itemstopped', [Object.assign({ mediaSource: { Id: 'x' }, positionMs: 2 }, info)]);
        await turns();
        return t.since().filter(l => !/ get/.test(l)).concat(t.current());
    };
    pinned("own queue: 'itemstopped' with a next item of its own", await stopped({ item: f1, nextItem: { item: f2 }, nextMediaType: 'Video' }), [
        'report stopped: f1 at 20000, queue f1,f2', 'pm playbackstop: exo, next f2', 'exo']);
    t.pm.progress();
    t.Events.trigger(t.exo, 'pause');
    pinned('own queue: ...until it says it started that one, no progress is reported', [t.since().filter(l => l.startsWith('report')), t.pm.stops.map(i => i.nextItem.Id)], [[], ['f2']]);
    t.Events.trigger(t.exo, 'itemstarted', [f2, { Id: 'f2' }]);
    t.since();
    pinned("own queue: 'itemstopped' with a next item another player takes: destroyed and left", await stopped({ item: f2, nextItem: { item: song('s1') }, nextMediaType: 'Audio' }), [
        'report stopped: f2 at 20000, queue f1,f2', 'pm playbackstop: exo, next s1', 'exo destroy', 'pm playerchange: none, was exo', 'none']);
    t.Events.trigger(t.exo, 'itemstarted', [f2, { Id: 'f2' }]);
    t.since();
    pinned("own queue: 'itemstopped' with nothing next: the same", await stopped({ item: f2, positionMs: undefined }), [
        'report stopped: f2 at 0, queue f1,f2', 'pm playbackstop: exo, next nothing', 'exo destroy', 'pm playerchange: none, was exo', 'none']);
    pinned("own queue: what its 'playbackstart' and 'playbackstop' say: the first item once, the next, the position", states, [
        [null, true], ['Video', 'f2', 20000], [true, false], ['Audio', 's1', 20000], [false, false], [null, null, 0]]);
}

// ---- a queue of its own: one with less to say

// The Android app's ExoPlayer has no getRepeatMode, getPlaylistSync or currentSrc: what 12.4 asks of a current player
// throws on it (getPlayerState, 2188-2229; addPlaylistToPlaybackReport, 106-129; isPlaying, 987-991).
async function oneWithLessToSay() {
    const t = page();
    ['getRepeatMode', 'currentSrc'].forEach(name => delete t.exo[name]);
    pinned('own queue: no getRepeatMode, no currentSrc: its state and isPlaying throw', [
        thrown(() => t.pm.getPlayerState(t.exo)), thrown(() => t.pm.isPlaying(t.exo))],
    ['TypeError: p[name] is not a function', 'TypeError: p.currentSrc is not a function']);
}

// ---- another device: made current and left

// setCurrentPlayerInternal (953-982): a target is needed; the player that is left and the one that comes are told
// (endPlayerUpdates, beginPlayerUpdates, 4336-4346), before 'playerchange'. removeActivePlayer and removeActiveTarget
// (4352-4364) leave the current one when it is the one named.
async function madeCurrentAndLeft() {
    const t = page();
    ['beginPlayerUpdates', 'endPlayerUpdates'].forEach(name => { t.cast[name] = () => t.said('cast', name); });
    const steps = [thrown(() => t.pm.setActivePlayer(t.cast)), t.current()];
    t.pm.setActivePlayer('cast', TV);
    steps.push(...t.since(), t.current(), t.pm.getPlayerInfo().deviceName);
    t.pm.removeActivePlayer('another');
    t.pm.removeActiveTarget('another');
    steps.push(...t.since(), t.current());
    t.pm.removeActivePlayer('cast');
    steps.push(...t.since(), t.current());
    t.pm.setActivePlayer(t.cast, TV);
    t.since();
    t.pm.removeActiveTarget('tv');
    steps.push(...t.since(), t.current());
    t.pm.setActivePlayer(t.cast, TV);
    t.pm.setDefaultPlayerActive();
    steps.push(t.current());
    pinned('another device: made current by name, told so, and left', steps, [
        'Error: targetInfo cannot be null', 'none',
        'cast beginPlayerUpdates', 'pm playerchange: cast, was none', 'cast', 'TV',
        'cast',
        'cast endPlayerUpdates', 'pm playerchange: none, was cast', 'none',
        'cast endPlayerUpdates', 'pm playerchange: none, was cast', 'none',
        'none'
    ]);
    t.pm.setActivePlayer(t.cast, TV);
    t.since();
    t.Events.trigger(t.cast, 'pause');
    t.Events.trigger(t.cast, 'stopped');
    await turns();
    pinned("another device: its events are the page's to hear, not the manager's", t.since(), []);
}

// ---- another device: pairing

// trySetActivePlayer (827-867): 'pairing' at once, then 'paired' and the player current, or 'pairerror'; a target being
// paired with is not paired with twice; a player with no tryPair pairs at once (promise resolved).
async function pairing() {
    const t = page();
    let settle;
    t.cast.tryPair = info => {
        t.said('cast', 'tryPair ' + info.id);
        return new t.window.Promise((resolve, reject) => { settle = { resolve, reject }; });
    };
    t.pm.trySetActivePlayer('cast', TV);
    t.pm.trySetActivePlayer('cast', TV);
    await turns();
    const waiting = t.since().concat(t.current());
    settle.reject();
    await turns();
    const failed = t.since().concat(t.current());
    t.pm.trySetActivePlayer(t.cast, TV);
    settle.resolve();
    await turns();
    pinned('another device: pairing, asked for twice; one that fails; one that works', [waiting, failed, t.since().concat(t.current())], [
        ['cast tryPair tv', 'pm pairing', 'none'],
        ['pm pairerror', 'none'],
        ['cast tryPair tv', 'pm pairing', 'pm paired', 'pm playerchange: cast, was none', 'cast']
    ]);
    t.pm.setDefaultPlayerActive();
    delete t.cast.tryPair;
    t.since();
    t.pm.trySetActivePlayer(t.cast, TV);
    const atOnce = t.since();
    await turns();
    pinned('another device: one that cannot pair is current a moment later', [atOnce, t.since()], [['pm pairing'], ['pm paired', 'pm playerchange: cast, was none']]);
}

// ---- another device: what plays here goes on there

// remotecontrolautoplay.js 5-46: a listener of 'playerchange': the local player stopped, its item and the queue played
// there, from the same place.
async function whatPlaysGoesOnThere() {
    const t = page();
    await t.play([song('s1'), song('s2')], { startIndex: 1 });
    t.audio.ms = 5000;
    t.since();
    t.pm.setActivePlayer(t.cast, TV);
    await turns();
    pinned('another device: made current over a playing song', t.since().concat(t.current()), [
        'pm playerchange: cast, was audio',
        'audio stop(true)',
        'report stopped: s2 at 50000000, queue s1,s2',
        'pm playbackstop: audio, next nothing',
        'audio destroy',
        'cast play s1,s2 from 1 at 50000000',
        'cast'
    ]);
}

// ---- another device: a play while it is current

// play (2115-2126) is the current player's own when it is not local. The players for an item (getAutomaticPlayers,
// 235-244) are then the current one alone.
async function aPlayWhileItIsCurrent() {
    const t = page();
    t.pm.setActivePlayer(t.cast, TV);
    t.since();
    const answer = await t.pm.play({ items: [song('s1')] });
    await turns();
    pinned('another device: a play is its own', [answer, t.since(), t.pm.playlist.length], ['sent', ['cast play s1 from undefined at undefined'], 0]);
    await t.pm.play({ items: [song('s1')], enableRemotePlayers: false }).then(() => check('another device: ...', false), e =>
        pinned('another device: a play for this device alone is refused', e.message, 'Remote players are disabled'));
}

// ---- both: the calls handed on

// Each of these methods asks a player that enableLocalPlaylistManagement says no to, the one given or the current one,
// and gives it what comes before the player: 3093, 3108, 3141, 3161, 3170, 3212, 3237, 1303, 1343, 1488, 1528 (a null given
// is the current one), 4253, 4262, 4279 (a null given is none). setCurrentPlaylistItem and movePlaylistItem take one
// and two arguments before it.
async function theCallsHandedOn() {
    for (const [who, make] of [['own queue', t => t.pm.setActivePlayer(t.exo)], ['another device', t => t.pm.setActivePlayer(t.cast, TV)]]) {
        const t = page();
        make(t);
        t.since();
        const p = t.pm.getCurrentPlayer(), given = { setCurrentPlaylistItem: ['id'], setAudioStreamIndex: [2], setSubtitleStreamIndex: [3],
            movePlaylistItem: ['id', 1], setRepeatMode: ['RepeatAll'], removeFromPlaylist: [['id']] };
        const fallsBack = [];
        const wrong = HANDED_ON.filter(call => {
            const args = given[call] || [];
            const answers = [t.pm[call](...args), t.pm[call](...args, p)];
            const lines = t.since(), line = `${p.name} ${call}(${args.map(a => JSON.stringify(a)).join(', ')})`;
            thrown(() => t.pm[call](...args, null)); // setRepeatMode's own event then has nobody to be on (4259)
            if (t.since().length) {
                fallsBack.push(call);
            }
            return lines.join('\n') !== [line, line].join('\n') || answers.some(a => a !== `${call} of ${p.name}`);
        });
        pinned(who + ': the calls handed on, to the current player and to one named', wrong, []);
        pinned(who + ': with a null given, all but the modes go to the current player', HANDED_ON.filter(call => !fallsBack.includes(call)),
            ['getRepeatMode', 'getQueueShuffleMode', 'setRepeatMode']);
        t.pm.setActivePlayer(t.audio); // whose queue is empty
        t.since();
        pinned(who + ': a player named that is not current', [t.pm.getCurrentPlaylistIndex(p), t.pm.getCurrentPlaylistIndex()], ['getCurrentPlaylistIndex of ' + p.name, -1]);
    }
}

// ---- both: Add to queue and Play next

// queueAll (3299-3341): another device's player is told at once, its call given { items }; one with its own queue is
// given the items once songs have their addresses (3316-3333). A player the manager keeps the queue of hears
// 'playlistitemadd'.
async function addedToTheQueue() {
    const t = page();
    t.exo.canPlayMediaType = () => true;
    [t.exo, t.cast].forEach(p => ['queue', 'queueNext'].forEach(name => {
        p[name] = o => t.said(p.name, `${name} ${o.items ? 'items ' + ids(o.items) : 'a list ' + ids(o)}${(o.items || o).some(i => i.PresetMediaSource) ? ', with addresses' : ''}`);
    }));
    t.pm.setActivePlayer(t.cast, TV);
    t.since();
    t.pm.queue({ items: [song('s1')] });
    t.pm.queueNext({ items: [song('s2')] });
    await turns();
    const there = t.since();
    t.pm.setActivePlayer(t.exo);
    t.since();
    t.pm.queue({ items: [song('s3'), song('s4')] });
    t.pm.queueNext({ items: [film('f1')] });
    await turns();
    pinned('both: Add to queue and Play next, on another device and on a player with its own queue', [there, t.since(), t.pm.playlist.length], [
        ['cast queue items s1', 'cast queueNext items s2'], ['exo queue a list s3,s4, with addresses', 'exo queueNext a list f1'], 0]);
}

// ---- both: stop and seek

// stop (4066-4077) keeps what follows for a player the manager keeps no queue of; seek (1664-1673) is the player's own;
// currentTime and duration of another device's are what it says (1625-1648, 2246-2264), as ticks for duration.
async function stopAndSeek() {
    const t = page();
    t.cast.seek = ticks => { t.said('cast', 'seek ' + ticks); return 'seek of cast'; };
    t.exo.seek = ticks => { t.said('exo', 'seek ' + ticks); return 'seek of exo'; };
    t.cast.ms = 7;
    t.pm.setActivePlayer(t.cast, TV);
    t.since();
    pinned('both: seek is its own, never below 0; the time and the length another device gives are taken as they are', [
        t.pm.seek(-5), t.pm.seek(80, t.exo), t.pm.currentTime(), t.pm.duration(), t.since()], ['seek of cast', 'seek of exo', 7, 600000, ['cast seek 0', 'exo seek 80']]);
    t.exo.seekRelative = () => {};
    pinned("both: a seekRelative of a player's own is refused", thrown(() => t.pm.seekRelative(5, t.exo)), "Error: not modelled: a seekRelative of a player's own (exo)");
    t.pm.setDefaultPlayerActive();
    await t.play([song('s1'), song('s2')]);
    t.since();
    t.pm.stop(t.cast);
    t.Events.trigger(t.audio, 'stopped');
    await turns();
    pinned("both: a stop of another device's player does not keep the queue here from going on", t.since().filter(l => /stop\(|play$/.test(l)), [
        'cast stop(true)', 'audio stop(false)', 'audio play']);
}

// ---- both: its own state, volume and tracks

// getPlayerState (2188-2190): its own, when it has one. initLegacyVolumeMethods (3708-3715): a player that lacks
// getVolume or setVolume gets both, over its volume().
async function itsOwnState() {
    const t = page({ players: [] });
    const own = { NowPlayingItem: { Id: 'there' }, PlayState: {} };
    t.cast.getPlayerState = () => own;
    t.audio.getPlayerState = () => own;
    let volume = 30;
    delete t.exo.setVolume;
    t.exo.volume = v => { if (v == null) { return volume; } volume = v; return undefined; };
    [t.cast, t.exo, t.audio].forEach(p => t.pm.attach(p));
    pinned('both: the state another device gives is taken as it is, not one a player here has', [
        t.pm.getPlayerState(t.cast) === own, t.pm.getPlayerState(t.audio) === own], [true, false]);
    const before = t.pm.getVolume(t.exo);
    t.pm.setVolume(45, t.exo);
    pinned('both: volume() stands in for a missing setVolume, and for getVolume with it', [before, volume, t.pm.getVolume(t.exo)], [30, 45, 45]);
    ['getSecondarySubtitleStreamIndex', 'setSecondarySubtitleStreamIndex', 'playbackStartTime'].forEach(name => {
        t.cast[name] = (...args) => `${name}(${args.join()}) of cast`;
    });
    t.exo.secondarySubtitleStreamIndex = 6;
    pinned("both: one that has no second subtitle to tell: its player data's (1499-1515)", t.pm.getSecondarySubtitleStreamIndex(t.exo), 6);
    pinned('both: the second subtitle and the start time are its own', [
        t.pm.getSecondarySubtitleStreamIndex(t.cast), t.pm.setSecondarySubtitleStreamIndex(4, t.cast), t.pm.playbackStartTime(t.cast)],
    ['getSecondarySubtitleStreamIndex() of cast', 'setSecondarySubtitleStreamIndex(4) of cast', 'playbackStartTime() of cast']);
}

// ---- a player whose queue the manager keeps: its reports carry the queue

// reportPlayback (79-104) with addPlaylistToPlaybackReport (115-129): a start, a stop and a change to the queue
// (3691, 3696, 3701), not a timeupdate or a change of mode; an entry of another server names it.
async function reportsCarryTheQueue() {
    const t = page();
    await t.play([song('s1'), song('s2', { ServerId: 'srv2' })]);
    t.pm.setRepeatMode('RepeatAll');
    t.pm.progress();
    await t.pm.queue({ items: [song('s3')] });
    t.pm.movePlaylistItem(t.pm.playlist[2].PlaylistItemId, 1);
    t.pm.removeFromPlaylist([t.pm.playlist[1].PlaylistItemId]);
    await t.pm.stop();
    await turns();
    pinned('the queue in the reports', t.since().filter(l => l.startsWith('report')), [
        'report start: s1 at 0, queue s1,s2',
        'report progress: s1 at 0, on repeatmodechange, queue left out',
        'report progress: s1 at 0, on timeupdate, queue left out',
        'report progress: s1 at 0, on playlistitemadd, queue s1,s2,s3',
        'report progress: s1 at 0, on playlistitemmove, queue s1,s3,s2',
        'report progress: s1 at 0, on playlistitemremove, queue s1,s2',
        'report stopped: s1 at 0, queue s1,s2'
    ]);
    pinned('the queue in the reports: an entry is its id and its place, and its server when it is another',
        t.pm.reports[0].NowPlayingQueue.map(i => Object.keys(i).join()), ['Id,PlaylistItemId', 'Id,PlaylistItemId,ServerId']);
}

// ---- the run

const SECTIONS = [itsItemsHandedOver, songsGetTheirAddress, overAPlayingItem, reachedThroughTheQueue, theItemItStarted, oneWithLessToSay,
    madeCurrentAndLeft, pairing, whatPlaysGoesOnThere, aPlayWhileItIsCurrent, theCallsHandedOn, addedToTheQueue, stopAndSeek, itsOwnState,
    reportsCarryTheQueue];
run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
