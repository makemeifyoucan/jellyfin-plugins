'use strict';
// tools/fake-jellyfin-players.js: Jellyfin's own players, held to jellyfin-web 12.4. Each section plays a scenario on a
// player and the fake media element (installFakeMedia), and compares what happened with lines written here, read
// against the cited lines of 12.4: A is src/plugins/htmlAudioPlayer/plugin.js, H src/components/htmlMediaHelper.js.
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin-players.test.js
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, the page, the trace, a play)
//   The audio player: stop(true) fades; no timeupdate or volumechange while it fades; a fade cut short; destroy()
//   before any play; no fade on a TV; a start position; a play the browser refuses; the element's errors; the page's
//   own element; under the fake playbackManager
//   the run
// First, before jsdom: the run's timers on the virtual clock (tools/virtual-clock.js), as in the suites that use the fake.
const virtualClock = require('../virtual-clock');
const { JSDOM } = require('jsdom');
const { checks } = require('../checks');
const { installFakeMedia, makeDeps, eventsOf, makePlaybackManager } = require('../fake-jellyfin');
const { makeHtmlAudioPlayer } = require('../fake-jellyfin-players');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });

// ---- shared helpers

// Lets queued events and promise chains run: each turn is one setTimeout(0).
const turns = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pinned = (name, got, expected) => check(name, JSON.stringify(got) === JSON.stringify(expected), got);
const song = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' });
const PROFILE = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }], TranscodingProfiles: [] };

// A page with the fake media, deps (a saved volume, the device's features, a profile) and the audio player. The trace
// holds the element's events, each with its volume, and the player's events, in the order they come.
function page(extra, options) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const media = installFakeMedia(window);
    media.defaultDuration = 180;
    const deps = makeDeps(window, null, Object.assign({ profile: PROFILE }, extra));
    const player = makeHtmlAudioPlayer(window, deps, options);
    const Events = eventsOf(window);
    const trace = [];
    media.onevent = (el, type) => trace.push(`element ${type}${type === 'volumechange' ? ' ' + el.volume.toFixed(2) : ''}`);
    for (const name of ['timeupdate', 'volumechange', 'pause', 'unpause', 'playing', 'waiting', 'stopped', 'error']) {
        Events.on(player, name, (e, info) => trace.push(`player ${name}${info && info.type ? ' ' + info.type : ''}`));
    }
    const since = () => trace.splice(0);
    return { window, media, deps, player, Events, since, element: () => window.document.querySelector('.mediaPlayerAudio') };
}

// The stream info playbackManager gives a player (createStreamInfo), for a direct play from the server.
const streamInfo = (id, more) => Object.assign({
    url: 'http://srv/Audio/' + id + '/stream.mp3?Static=true', item: song(id), mediaSource: { Id: id, IsRemote: false },
    playerStartPositionTicks: 0, transcodingOffsetTicks: 0, playMethod: 'DirectPlay', mediaType: 'Audio'
}, more);

// A play run to its 'playing', 5 s in; the trace emptied.
async function playing(t, more) {
    const played = t.player.play(streamInfo('s1', more));
    await turns();
    await played;
    t.media.advance(t.element(), 5);
    await turns();
    t.since();
}

// ---- the audio player: stop(true) fades

// A 236-268 and A 17-37: the volume drops by 0.15 at once (A 22) and every 100 ms after (A 33-35) until it is 0
// (A 26-28); then the element is paused, its volume put back (A 257-258), 'stopped' triggered (A 260, H 355) and the
// player destroyed (A 262-264: resetSrc, H 188-192). The element's events after the last step of the fade are queued
// in the same task as the two resetSrc (onEndedInternal's, H 345, and destroy's, A 272), and each load removes the
// events its element had queued (the HTML spec's load algorithm; the fake's too): the volume back to 0, the pause and
// the volume put back never reach a listener, and of the two loads only the second's 'emptied' does.
async function stopTrueFades() {
    const t = page({ settings: { volume: 0.5 } });
    await playing(t);
    const el = t.element();
    const stopped = t.player.stop(true);
    const atOnce = el.volume;
    await sleep(1000);
    await stopped;
    await turns();
    check('audio: stop(true) takes 0.15 off the volume at once', Math.abs(atOnce - 0.35) < 1e-9, atOnce);
    pinned('audio: stop(true) fades every 100 ms to 0, then pauses, puts the volume back, stops and empties the element', t.since(), [
        'element volumechange 0.35',
        'element volumechange 0.20',
        'element volumechange 0.05',
        'player stopped',
        'element emptied'
    ]);
    check('audio: after the fade, the volume is back, the element paused and empty, the player has no source',
        el.volume === 0.5 && el.paused && !el.getAttribute('src') && t.player.currentSrc() === null && t.player._isFadingOut === false,
        { volume: el.volume, paused: el.paused, src: el.getAttribute('src'), currentSrc: t.player.currentSrc() });
}

// ---- the audio player: no timeupdate or volumechange while it fades

// A 329-332, A 336-342: while _isFadingOut, the handlers pass nothing on (and save no volume).
async function nothingPassedOnWhileFading() {
    const t = page({ settings: { volume: 1 } });
    await playing(t);
    const stopped = t.player.stop(true);
    t.media.advance(t.element(), 0.05);
    await sleep(150);
    const lines = t.since().filter(l => l.startsWith('player'));
    pinned('audio: while it fades, no timeupdate and no volumechange from the player', lines, []);
    check('audio: ...and the saved volume is the one before the fade', t.deps.appSettings.get('volume') === '1', t.deps.appSettings.get('volume'));
    await sleep(1000);
    await stopped;
}

// ---- the audio player: a fade cut short

// The jellyfin-web bug Web Client Fixes' audio-fade fix is for: stop(false) during a fade cancels its timer (A 237), so
// the fade never ends and A 257-258 never run; _isFadingOut stays set (set at A 18, cleared only at A 27) and the volume
// stays down. The next play does not put it back: createMediaElement returns its element (A 278-280) before the line
// that sets the saved volume (A 294).
async function aFadeCutShort() {
    const t = page({ settings: { volume: 0.5 } });
    await playing(t);
    const el = t.element();
    t.player.stop(true);
    await sleep(150);
    await t.player.stop(false);
    await turns();
    const cut = el.volume;
    await sleep(1000);
    check('audio: a fade cut short by stop(false): it never goes on, the volume stays down, _isFadingOut stays set',
        Math.abs(el.volume - cut) < 1e-9 && cut > 0 && cut < 0.5 && t.player._isFadingOut === true, { volume: el.volume, cut, fading: t.player._isFadingOut });
    t.since();
    const played = t.player.play(streamInfo('s2'));
    await turns();
    await played;
    t.media.advance(el, 1);
    await turns();
    check('audio: ...the next play does not put the volume back, and passes on no timeupdate or volumechange',
        Math.abs(el.volume - cut) < 1e-9 && !t.since().some(l => l === 'player timeupdate' || l === 'player volumechange'), el.volume);
}

// ---- the audio player: destroy() before any play

// A 270-273: with no element, unBindEvents (A 225-226) reads removeEventListener of undefined.
async function destroyBeforeAnyPlay() {
    const t = page();
    let error = null;
    try {
        t.player.destroy();
    } catch (e) {
        error = e;
    }
    check('audio: destroy() on a player that never played throws a TypeError', error instanceof TypeError, String(error));
}

// ---- the audio player: no fade on a TV

// A 47-51, A 243: browser.tv says no fade; stop(true) pauses and stops at once.
async function noFadeOnATv() {
    const t = page({ settings: { volume: 0.5 } }, { tv: true });
    await playing(t);
    await t.player.stop(true);
    const lines = t.since();
    check('audio: on a TV, stop(true) stops at once, the volume untouched', lines[0] === 'player stopped'
        && !lines.some(l => l.startsWith('element volumechange')) && t.element().volume === 0.5, lines);
}

// ---- the audio player: a start position

// A 156-160: the start position goes on the URL as #t=<seconds>; at 'playing' the helper seeks there once the
// duration is known (H 135-168), here at once.
async function aStartPosition() {
    const t = page();
    const played = t.player.play(streamInfo('s1', { playerStartPositionTicks: 300000000 }));
    await turns();
    await played;
    await turns();
    const el = t.element();
    check('audio: a start position: #t=30 on the source, and the element seeks to 30 s at its start',
        el.getAttribute('src') === 'http://srv/Audio/s1/stream.mp3?Static=true#t=30' && el.currentTime === 30
        && t.player.currentSrc() === 'http://srv/Audio/s1/stream.mp3?Static=true#t=30', { src: el.getAttribute('src'), time: el.currentTime });
}

// ---- the audio player: a play the browser refuses

// H 198-214: play() refused with NotAllowedError is swallowed: the player's play resolves, and the error handler is
// bound all the same. Another refusal rejects it.
async function aRefusedPlay() {
    const t = page();
    t.media.playRejects = 'NotAllowedError';
    const allowed = await t.player.play(streamInfo('s1')).then(() => 'resolved', e => 'rejected ' + (e && e.name));
    const t2 = page();
    t2.media.playRejects = 'NotSupportedError';
    const unsupported = await t2.player.play(streamInfo('s1')).then(() => 'resolved', e => 'rejected ' + (e && e.name));
    pinned('audio: a play the browser refuses: NotAllowedError swallowed, NotSupportedError passed on', [allowed, unsupported],
        ['resolved', 'rejected NotSupportedError']);
}

// ---- the audio player: the element's errors

// A 367-403 and H 112-119: codes 2, 3 and 4 are the player's 'error' with NETWORK_ERROR, MEDIA_DECODE_ERROR and
// MEDIA_NOT_SUPPORTED; 1 (MEDIA_ERR_ABORTED) and an unknown code are dropped. The handler is bound once play() has
// settled (H 194-196).
async function theElementsErrors() {
    const got = [];
    for (const code of [1, 2, 3, 4, 5]) {
        const t = page();
        await playing(t);
        t.media.fail(t.element(), code);
        await turns();
        got.push(code + ': ' + (t.since().filter(l => l.startsWith('player error')).join() || 'nothing'));
    }
    pinned("audio: the element's errors", got, [
        '1: nothing',
        '2: player error NETWORK_ERROR',
        '3: player error MEDIA_DECODE_ERROR',
        '4: player error MEDIA_NOT_SUPPORTED',
        '5: nothing'
    ]);
}

// ---- the audio player: the page's own element

// A 282-291: an element with the class mediaPlayerAudio already in the page is used; else one is made, hidden, at the
// end of the body. The saved volume is set as the element is first taken, unless the device has physical volume
// control (A 293-295).
async function thePagesOwnElement() {
    const t = page({ settings: { volume: 0.25 } });
    const own = t.window.document.createElement('audio');
    own.className = 'mediaPlayerAudio';
    t.window.document.body.appendChild(own);
    await playing(t);
    const t2 = page({ settings: { volume: 0.25 }, features: ['physicalvolumecontrol'] });
    await playing(t2);
    pinned("audio: the page's own element used; a new one made hidden; the saved volume unless physical volume control", [
        t.element() === own, own.volume, t2.element().className, t2.element().volume
    ], [true, 0.25, 'mediaPlayerAudio hide', 1]);
}

// ---- the audio player: under the fake playbackManager

// The player in a list of players (options.players): the manager's play reaches it, the song plays, and pm.stop() goes
// through its fade (stop(true), A 243-265) to the manager's 'playbackstop'.
async function underTheManager() {
    const t = page({ settings: { volume: 0.5 } });
    const pm = makePlaybackManager(t.window, null, { players: [t.player], errorDelay: 0 });
    t.deps.playbackManager = pm;
    const order = [];
    t.Events.on(pm, 'playbackstart', () => order.push('pm playbackstart'));
    t.Events.on(pm, 'playbackstop', () => order.push('pm playbackstop'));
    await pm.play({ items: [song('s1')] });
    await turns();
    const el = t.element();
    const startedOn = el.getAttribute('src');
    pm.stop();
    await sleep(1000);
    await turns();
    pinned('audio: under the manager, a song plays from its direct URL and pm.stop() fades it out', [
        startedOn, order.join(), el.volume, el.paused, pm.getCurrentPlayer() === null
    ], [
        'http://srv/Audio/s1/stream.mp3?Static=true&mediaSourceId=s1&deviceId=dev1&ApiKey=token&Tag=etags1',
        'pm playbackstart,pm playbackstop', 0.5, true, true
    ]);
}

// ---- the run

const SECTIONS = [stopTrueFades, nothingPassedOnWhileFading, aFadeCutShort, destroyBeforeAnyPlay, noFadeOnATv, aStartPosition,
    aRefusedPlay, theElementsErrors, thePagesOwnElement, underTheManager];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
