'use strict';
// tools/fake-jellyfin-players.js: Jellyfin's own players, held to jellyfin-web 12.4. Each section plays a scenario on a
// player and the fake media element (installFakeMedia), and compares what happened with lines written here, read
// against the cited lines of 12.4: A is src/plugins/htmlAudioPlayer/plugin.js, V src/plugins/htmlVideoPlayer/plugin.js,
// H src/components/htmlMediaHelper.js.
// npm ci (once, at the repository root), then: node tools/tests/fake-jellyfin-players.test.js
// A new section: a function of its own under a "// ---- " header, added to SECTIONS at the end and to this map.
//
// Map of the sections, in order:
//   shared helpers (turns, the page, the trace, a play)
//   The audio player: stop(true) fades; no timeupdate or volumechange while it fades; a fade cut short; destroy()
//   before any play; no fade on a TV
//   Both players: a start position; (the audio player) a play the browser refuses; a play whose source fails; the
//   element's errors
//   The audio player: the page's own element; under the fake playbackManager
//   The video player: stop(false) twice; stop(true) destroys; a fullscreen play and one that is not; the saved volume;
//   what it supports; both players under the fake playbackManager
//   Both players: what is their own. The audio player: normalization. The video player: an FLV
//   A browser with MediaSource (options.hls): the audio player's HEAD request; one that a stop overtakes; HLS on both
//   players; a stop before the playlist; hls.js's errors, and its recoveries; under the fake playbackManager
//   The video player: its tracks; the wait before its element gets a source, with a stop and the next play inside it, on
//   the plain path and through hls.js
//   the run
// First, before jsdom: the run's timers on the virtual clock (tools/virtual-clock.js), as in the suites that use the fake.
const virtualClock = require('../virtual-clock');
const { JSDOM } = require('jsdom');
const { checks } = require('../checks');
const { installFakeMedia, makeDeps, eventsOf, makePlaybackManager } = require('../fake-jellyfin');
const { makeHtmlAudioPlayer, makeHtmlVideoPlayer } = require('../fake-jellyfin-players');
const { makeHls } = require('../fake-hls');

// A passing check is progress for the clock (tools/checks.js says why).
const { check, run } = checks({ onPass: () => virtualClock.progress() });

// ---- shared helpers

// Lets queued events and promise chains run: each turn is one setTimeout(0).
const turns = async (n = 20) => { for (let i = 0; i < n; i++) { await new Promise(r => setTimeout(r, 0)); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pinned = (name, got, expected) => check(name, JSON.stringify(got) === JSON.stringify(expected), got);
const song = id => ({ Id: id, Name: 'Song ' + id, Type: 'Audio', MediaType: 'Audio', ServerId: 'srv1', RunTimeTicks: 1800000000, Container: 'mp3', AudioCodec: 'mp3' });
const movie = id => ({ Id: id, Name: 'Video ' + id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000, Container: 'mp4' });
const PROFILE = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' },
    { Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }], TranscodingProfiles: [] };

// A page with the fake media, deps (a saved volume, the device's features, a profile) and the audio player (the video
// player with video), in a browser with MediaSource with options.mse (Hls: its hls.js). The trace holds the element's events, each with its volume, and the player's events, in the
// order they come.
function page(extra, options, video) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' });
    const window = dom.window;
    const media = installFakeMedia(window);
    media.defaultDuration = 180;
    const deps = makeDeps(window, null, Object.assign({ profile: PROFILE }, extra));
    const Hls = options && options.mse ? makeHls(window) : null;
    const given = Object.assign({ hls: Hls }, options);
    const player = video ? makeHtmlVideoPlayer(window, deps, given) : makeHtmlAudioPlayer(window, deps, given);
    const Events = eventsOf(window);
    const trace = [];
    media.onevent = (el, type) => trace.push(`element ${type}${type === 'volumechange' ? ' ' + el.volume.toFixed(2) : ''}`);
    for (const name of ['timeupdate', 'volumechange', 'pause', 'unpause', 'playing', 'waiting', 'stopped', 'error']) {
        Events.on(player, name, (e, info) => trace.push(`player ${name}${info && info.type ? ' ' + info.type : ''}`));
    }
    const since = () => trace.splice(0);
    const document = window.document;
    return { window, media, deps, player, Events, since, document, Hls,
        element: () => document.querySelector(video ? 'video' : '.mediaPlayerAudio'),
        container: () => document.querySelector('.videoPlayerContainer') };
}

const videoPage = (extra, options) => page(extra, options, true);

// The stream info playbackManager gives a player (createStreamInfo), for a direct play from the server.
const streamInfo = (id, more) => Object.assign({
    url: 'http://srv/Audio/' + id + '/stream.mp3?Static=true', item: song(id), mediaSource: { Id: id, IsRemote: false },
    playerStartPositionTicks: 0, transcodingOffsetTicks: 0, playMethod: 'DirectPlay', mediaType: 'Audio'
}, more);

// The same for a video.
const videoInfo = (id, more) => Object.assign({
    url: 'http://srv/Videos/' + id + '/stream.mp4?Static=true', item: movie(id), mediaSource: { Id: id, IsRemote: false },
    playerStartPositionTicks: 0, transcodingOffsetTicks: 0, playMethod: 'DirectPlay', mediaType: 'Video', fullscreen: true
}, more);

// A play run to its 'playing', 5 s in; the trace emptied.
async function playing(t, more) {
    const played = t.player.play((t.player.id === 'htmlvideoplayer' ? videoInfo : streamInfo)('s1', more));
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

// ---- both players: a start position

// A 156-160 and V 600-602: the start position goes on the URL as #t=<seconds>; at 'playing' the helper seeks there
// once the duration is known (H 135-168), here at once.
async function aStartPosition() {
    for (const [kind, t, url] of [['audio', page(), 'http://srv/Audio/s1/stream.mp3?Static=true'],
        ['video', videoPage(), 'http://srv/Videos/s1/stream.mp4?Static=true']]) {
        const played = t.player.play((kind === 'video' ? videoInfo : streamInfo)('s1', { playerStartPositionTicks: 300000000 }));
        await turns();
        await played;
        await turns();
        const el = t.element();
        check(kind + ': a start position: #t=30 on the source, and the element seeks to 30 s at its start',
            el.getAttribute('src') === url + '#t=30' && el.currentTime === 30 && t.player.currentSrc() === url + '#t=30',
            { src: el.getAttribute('src'), time: el.currentTime });
    }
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

// ---- both players: a play whose source fails

// The element's part is the browser's (fake-jellyfin-differences.test.js, 'a play whose source fails'): Chromium pauses
// it, so the player says paused, and passes the element's 'pause' on, until playbackManager's retry; Firefox doesn't.
async function aPlayWhoseSourceFails() {
    for (const kind of ['audio', 'video']) {
        const got = [];
        for (const firefox of [false, true]) {
            const t = kind === 'video' ? videoPage() : page();
            t.media.defaultDuration = undefined;
            if (firefox) { t.media.pausesFailedPlay = false; }
            const outcome = t.player.play((kind === 'video' ? videoInfo : streamInfo)('s1')).then(() => 'resolved', e => e.name);
            await turns();
            t.since();
            t.media.fail(t.element(), 4);
            got.push([await outcome, t.player.paused()]);
            await turns();
            got.push(t.since().filter(l => l.startsWith('player')).join());
        }
        pinned(kind + ': a play whose source fails: rejected, the player paused (in Firefox not)', got,
            [['NotSupportedError', true], 'player timeupdate,player pause', ['NotSupportedError', false], '']);
    }
}

// ---- both players: the element's errors

// A 367-403, V 1193-1233 and H 112-119: codes 2, 3 and 4 are the player's 'error' with NETWORK_ERROR,
// MEDIA_DECODE_ERROR and MEDIA_NOT_SUPPORTED; 1 (MEDIA_ERR_ABORTED) and an unknown code are dropped. The handler is
// bound once play() has settled (H 194-196).
async function theElementsErrors() {
    for (const kind of ['audio', 'video']) {
        const got = [];
        for (const code of [1, 2, 3, 4, 5]) {
            const t = kind === 'video' ? videoPage() : page();
            await playing(t);
            t.media.fail(t.element(), code);
            await turns();
            got.push(code + ': ' + (t.since().filter(l => l.startsWith('player error')).join() || 'nothing'));
        }
        pinned(kind + ": the element's errors", got, [
            '1: nothing',
            '2: player error NETWORK_ERROR',
            '3: player error MEDIA_DECODE_ERROR',
            '4: player error MEDIA_NOT_SUPPORTED',
            '5: nothing'
        ]);
    }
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
    pinned('audio: under the manager, a song plays from its universal address and pm.stop() fades it out', [
        startedOn.split('?')[0], order.join(), el.volume, el.paused, pm.getCurrentPlayer() === null
    ], [
        'http://srv/Audio/s1/universal',
        'pm playbackstart,pm playbackstop', 0.5, true, true
    ]);
}

// ---- the video player: stop(false) twice

// V 942-961: stop runs the helper's ended function (H 342-360) whenever there is an element, with a source or not, so
// each stop(false) triggers 'stopped'. The element and its container stay. The helper clears _currentSrc (H 358), which
// V doesn't read: currentSrc() is the private source (V 383-385), set at V 661 and cleared by no line of V, so it still
// answers the URL, and the manager's isPlaying (P 987-991) says yes.
async function videoStopFalseTwice() {
    const t = videoPage();
    await playing(t);
    await t.player.stop(false);
    await t.player.stop(false);
    await turns();
    // Made after the stops: a manager that holds the player destroys it when it stops with nothing next (P 3586-3590).
    const pm = makePlaybackManager(t.window, null, { players: [t.player], errorDelay: 0 });
    pinned('video: stop(false) twice: stopped twice, the element and container stay, currentSrc() keeps the URL', [
        t.since().filter(l => l.startsWith('player')), !!t.element(), !!t.container(), t.player.currentSrc(), pm.isPlaying(t.player)
    ], [['player stopped', 'player stopped'], true, true, 'http://srv/Videos/s1/stream.mp4?Static=true', true]);
}

// ---- the video player: stop(true) destroys

// V 956-958, V 963-1006: the element leaves its container (V 991), the container the page (V 994-998), and hide-scroll
// goes from the body; the next play makes a new container, the body's first child (V 1853).
async function videoStopTrueDestroys() {
    const t = videoPage();
    await playing(t);
    const first = t.element();
    await t.player.stop(true);
    await turns();
    const after = [t.since().filter(l => l.startsWith('player')), first.parentNode, t.container(), t.document.body.className];
    await playing(t);
    pinned('video: stop(true) stops and takes the element and container out; the next play makes a new container first', [
        after, t.element() !== first && t.document.body.firstChild === t.container()
    ], [[['player stopped'], null, null, ''], true]);
}

// ---- the video player: a fullscreen play and one that is not

// V 1806-1853: a new container is made a turn after play is called, not yet in the page when play returns. A container
// made for a fullscreen play gets videoPlayerContainer-onTop (V 1812-1814), which the first 'playing' takes off (here at
// once: no OSD page, V 1126-1133); the body gets hide-scroll for a fullscreen play, new container or not (V 1861,
// V 1884). A container used again (V 1894) gets no onTop. Without htmlvideoautoplay, the element has controls until it
// plays (V 1820-1821, V 1109).
async function videoFullscreenOrNot() {
    const t = videoPage();
    const played = t.player.play(videoInfo('s1'));
    const atOnce = !!t.container();
    await Promise.resolve();
    await Promise.resolve();
    const made = [t.container().className, t.document.body.className, t.element().hasAttribute('controls')];
    await turns();
    await played;
    const started = [t.container().className, t.element().hasAttribute('controls')];
    await t.player.stop(false);
    const again = t.player.play(videoInfo('s2', { fullscreen: false }));
    t.document.body.classList.remove('hide-scroll');
    await turns();
    await again;
    const reused = [t.container().className, t.document.body.className];
    const t2 = videoPage({ features: ['htmlvideoautoplay'] });
    await playing(t2, { fullscreen: false });
    const t3 = videoPage();
    const fullAgain = t3.player.play(videoInfo('s1', { fullscreen: false }));
    await turns();
    await fullAgain;
    await t3.player.stop(false);
    t3.player.play(videoInfo('s2'));
    const onTopAgain = t3.container().className;
    await turns();
    pinned('video: a fullscreen play and one that is not', [atOnce, made, started, reused, [t2.container().className,
        t2.document.body.className, t2.element().outerHTML], [onTopAgain, t3.document.body.className]], [
        false, ['videoPlayerContainer videoPlayerContainer-onTop', 'hide-scroll', true], ['videoPlayerContainer', false],
        ['videoPlayerContainer', ''],
        ['videoPlayerContainer', '', '<video class="htmlvideoplayer" preload="metadata" autoplay="" webkit-playsinline="" playsinline="" crossorigin="anonymous" src="http://srv/Videos/s1/stream.mp4?Static=true"></video>'],
        ['videoPlayerContainer', 'hide-scroll']
    ]);
}

// ---- the video player: the saved volume

// V 1836-1838: the saved volume is set on a new element, unless the device has physical volume control; a volume the
// element changes to is saved (V 1055-1062, H 10-14). The trace has the player's event first: the fake media logs an
// element's event after its listeners ran.
async function videoSavedVolume() {
    const t = videoPage({ settings: { volume: 0.25 } });
    await playing(t);
    const t2 = videoPage({ settings: { volume: 0.25 }, features: ['physicalvolumecontrol'] });
    await playing(t2);
    t.player.setVolume(50);
    await turns();
    pinned('video: the saved volume on a new element unless physical volume control; a change saved and passed on', [
        t2.element().volume, t.deps.appSettings.get('volume'), t.since()
    ], [1, '0.125', ['player volumechange', 'element volumechange 0.13']]);
}

// ---- the video player: what it supports

// V 1946-1976 on jsdom with the fake media: a numeric playbackRate, no picture in picture, no Safari. V 2186-2221: the
// rates offered.
async function videoSupports() {
    const t = videoPage();
    const names = ['PictureInPicture', 'AirPlay', 'PlaybackRate', 'SetBrightness', 'SetAspectRatio', 'SecondarySubtitles'];
    pinned('video: supports PlaybackRate, SetBrightness, SetAspectRatio, SecondarySubtitles; the rates 12.4 offers', [
        names.filter(f => t.player.supports(f)), t.player.getSupportedPlaybackRates().map(r => r.name + '=' + r.id).join(),
        t.player.canPlayMediaType('Video'), t.player.canPlayMediaType('Audio')
    ], [['PlaybackRate', 'SetBrightness', 'SetAspectRatio', 'SecondarySubtitles'],
        '0.5x=0.5,0.75x=0.75,1x=1,1.25x=1.25,1.5x=1.5,1.75x=1.75,2x=2,2.5x=2.5,3x=3,3.5x=3.5,4.0x=4', true, false]);
}

// ---- the video player: both players under the fake playbackManager

// Both players in the list: a song plays in the audio player, a video in the video player, then a song again. The
// manager stops the current player as the next play takes another (destroy, P 3624-3628 and the fake's); the audio
// player's stop(true) fades.
async function bothPlayersUnderTheManager() {
    const t = page({ settings: { volume: 0.5 } });
    const videoPlayer = makeHtmlVideoPlayer(t.window, t.deps);
    const pm = makePlaybackManager(t.window, null, { players: [t.player, videoPlayer], errorDelay: 0 });
    t.deps.playbackManager = pm;
    const order = [];
    for (const name of ['playbackstart', 'playbackstop']) {
        t.Events.on(pm, name, (e, state) => order.push(name + ' ' + ((state && state.NowPlayingItem && state.NowPlayingItem.Id) || '')));
    }
    const step = async items => {
        await pm.play({ items });
        await sleep(1000);
        await turns();
        const p = pm.getCurrentPlayer();
        return p && p.id;
    };
    const ids = [await step([song('s1')]), await step([movie('v1')]), await step([song('s2')])];
    pinned('both players under the manager: audio, then video, then audio', [ids,
        t.document.querySelector('video') ? t.document.querySelector('video').getAttribute('src') : 'no video element',
        t.element().getAttribute('src').split('?')[0]
    ], [['htmlaudioplayer', 'htmlvideoplayer', 'htmlaudioplayer'], 'no video element',
        'http://srv/Audio/s2/universal']);
    pinned('both players under the manager: each play starts, and stops the one before', order.map(l => l.trim()), [
        'playbackstart', 'playbackstop', 'playbackstart', 'playbackstop', 'playbackstart'
    ]);
}

// ---- both players: what is their own

// As the players' proto comments say; a wrapper set on the player and then deleted (as Web Client Fixes' endReload
// does) finds the class's method again.
async function whatIsTheirOwn() {
    const own = (p, names) => names.filter(n => Object.prototype.hasOwnProperty.call(p, n));
    const names = ['name', 'id', 'isFetching', 'play', 'stop', 'destroy', 'currentSrc', 'currentTime', 'supports', 'onEnded', 'onError'];
    const audio = page().player, video = videoPage().player;
    video.currentTime = () => 'wrapped';
    delete video.currentTime;
    pinned("both players: their own properties as 12.4's, the rest their class's", [
        own(audio, names), own(video, names), video.currentTime === Object.getPrototypeOf(video).currentTime
    ], [['name', 'id', 'play', 'stop', 'destroy'], ['name', 'id', 'isFetching', 'onEnded', 'onError'], true]);
}

// ---- the audio player: normalization

// A 117-155, A 302-318: by default ('TrackGain') the element goes through a gain node on an AudioContext, once, the
// gain 10^(dB/20) of the item's NormalizationGain (else the album's), 1 with none; 'Off' leaves the element alone.
async function normalization() {
    const t = page();
    await playing(t, { item: Object.assign(song('s1'), { NormalizationGain: -6 }) });
    const first = t.player.normalizationGain;
    await t.player.stop(false);
    await playing(t);
    const t2 = page(null, { normalization: 'Off' });
    await playing(t2);
    pinned('audio: normalization: a gain node once, the item\'s gain, 1 with none; none when Off', [
        t.media.audio.sources, Math.abs(first - Math.pow(10, -6 / 20)) < 1e-12, t.player.normalizationGain,
        t.player.gainNode.gain.value, t2.media.audio.sources, 'gainNode' in t2.player
    ], [1, true, 1, 1, 0, false]);
}

// ---- the video player: an FLV

// V 649-650: a direct play of an FLV goes to flv.js, which is not modelled: the play is refused, after the play options
// and the element's crossOrigin are set as 12.4 sets them first (V 628, V 642-645); a transcode isn't refused.
async function videoFlv() {
    const mediaSource = { Id: 's1', IsRemote: false, Container: 'flv' };
    let t;
    const outcome = more => (t = videoPage()).player.play(videoInfo('s1', Object.assign({ mediaSource }, more))).then(() => 'played', e => e.message);
    const flv = await outcome();
    const setFirst = [t.player._currentPlayOptions && t.player._currentPlayOptions.mediaSource === mediaSource, t.element().crossOrigin];
    const transcoded = await outcome({ playMethod: 'Transcode' });
    pinned('video: a direct play of an FLV is refused (flv.js), its options and crossOrigin set first; a transcode plays',
        [flv, setFirst, transcoded], ['flv.js is not modelled (V 649-650)', [true, 'anonymous'], 'played']);
}

// ---- a browser with MediaSource: the audio player's HEAD request

// A 63-88 and 176-210: a HEAD for the address first (with its #t=), then the element's own path, its source set only
// once the request has answered; a failed one goes the same way; an answer that says HLS goes to hls.js. An address with
// .m3u8 in it is asked for nothing.
async function theHeadRequest() {
    const asked = [];
    let answer;
    const t = page(null, { mse: true, head: url => { asked.push(url); return new Promise((resolve, reject) => { answer = { resolve, reject }; }); } });
    const play = async (info, how) => {
        const played = t.player.play(info);
        await turns();
        const waiting = t.element().getAttribute('src');
        how();
        await turns();
        await played;
        return [waiting, t.element().getAttribute('src'), t.player.currentSrc()];
    };
    const url = 'http://srv/Audio/s1/stream.mp3?Static=true#t=30';
    pinned('audio, MediaSource: a HEAD first, the source after it', [await play(streamInfo('s1', { playerStartPositionTicks: 300000000 }), () => answer.resolve('audio/mpeg')), asked],
        [[null, url, url], [url]]);
    await t.player.stop(false);
    pinned('audio, MediaSource: a HEAD that fails', (await play(streamInfo('s2'), () => answer.reject(new Error('503'))))[1], 'http://srv/Audio/s2/stream.mp3?Static=true');
    await t.player.stop(false);
    pinned('audio, MediaSource: a HEAD that says HLS', (await play(streamInfo('s3'), () => answer.resolve('Application/x-mpegURL'))).slice(1),
        ['blob:http://srv/Audio/s3/stream.mp3?Static=true', 'http://srv/Audio/s3/stream.mp3?Static=true']);
    const requests = asked.length;
    await t.player.play(streamInfo('s4', { url: 'http://srv/audio/s4/master.m3u8?a=1' }));
    pinned('audio, MediaSource: an .m3u8 address: no HEAD, hls.js', [asked.length - requests, t.element().getAttribute('src'), t.Hls.instances.length], [0, 'blob:http://srv/audio/s4/master.m3u8?a=1', 2]);
    const plain = page(null, { head: () => { throw new Error('asked'); } });
    await plain.player.play(streamInfo('s1'));
    pinned('audio, no MediaSource: no HEAD', plain.element().getAttribute('src'), 'http://srv/Audio/s1/stream.mp3?Static=true');
    const own = page(null, { mse: true }); // the request's own answer: not HLS, a timer later
    await own.player.play(streamInfo('s1'));
    pinned('audio, MediaSource: a HEAD that no test answers', [own.element().getAttribute('src'), own.Hls.instances.length], ['http://srv/Audio/s1/stream.mp3?Static=true', 0]);
}

// ---- a browser with MediaSource: a stop during the HEAD request

// The player holds no source yet, so stop() finds nothing to stop (A 215-233), and the song plays once the request answers.
async function aStopDuringTheHead() {
    let answer;
    const t = page(null, { mse: true, head: () => new Promise(resolve => { answer = resolve; }) });
    const played = t.player.play(streamInfo('s1'));
    await turns();
    await t.player.stop(true);
    await turns();
    const stopped = t.since();
    answer('audio/mpeg');
    await turns();
    await played;
    pinned('audio, MediaSource: a stop during the HEAD stops nothing', [stopped.filter(l => l === 'player stopped').length, t.element().paused, t.player.currentSrc()],
        [0, false, 'http://srv/Audio/s1/stream.mp3?Static=true']);
}

// ---- a browser with MediaSource: HLS on both players

const HLS = { url: 'http://srv/videos/v1/master.m3u8?a=1', playMethod: 'Transcode', mediaSource: { Id: 'v1', TranscodingSubProtocol: 'hls', MediaStreams: [] } };

// V 647-648 and 552-588: hls.js takes the stream, the play begins as the playlist is parsed; a stop resets the element,
// destroys hls.js, then says 'stopped' (H 342-360); the next play destroys the one before (V 605, A 163).
async function hlsPlays() {
    const t = videoPage(null, { mse: true });
    t.Hls.hold = true;
    let played = null;
    t.player.play(videoInfo('v1', Object.assign({ playerStartPositionTicks: 50000000 }, HLS))).then(() => { played = true; });
    await turns();
    const hls = t.Hls.instances[0];
    const waiting = [played, t.element().getAttribute('src'), t.player.currentSrc(), hls.config.startPosition, t.element().paused];
    hls.manifest();
    await turns();
    pinned('video, HLS: hls.js, the play as the playlist is parsed', [waiting, played, t.element().paused],
        [[null, 'blob:http://srv/videos/v1/master.m3u8?a=1#t=5', 'http://srv/videos/v1/master.m3u8?a=1#t=5', 5, true], true, false]);
    let atStopped;
    t.Events.on(t.player, 'stopped', () => { atStopped = [hls.destroyed, t.player._hlsPlayer]; });
    await t.player.stop(false);
    pinned('video, HLS: hls.js is destroyed before \'stopped\'', atStopped, [true, null]);
    t.Hls.hold = false;
    await t.player.play(videoInfo('v1', HLS));
    await t.player.play(videoInfo('v2'));
    pinned('video, HLS: the next play destroys it, and an mp4 plays itself', [t.Hls.instances.map(h => h.destroyed), t.element().getAttribute('src')], [[true, true], 'http://srv/Videos/v2/stream.mp4?Static=true']);
    await t.player.play(videoInfo('v1', HLS));
    t.player.destroy();
    pinned('video, HLS: destroy() destroys it', [t.Hls.instances[2].destroyed, t.player._hlsPlayer], [true, null]);
    const plain = videoPage();
    await plain.player.play(videoInfo('v1', HLS));
    pinned('video, no MediaSource: the element plays the playlist', plain.element().getAttribute('src'), HLS.url);
    const container = videoPage(null, { mse: true });
    await container.player.play(videoInfo('v1', { url: 'http://tv/live', mediaSource: { Id: 'v1', Container: 'HLS' } }));
    pinned('video: a source whose container is HLS', container.Hls.instances.length, 1);
}

// ---- a browser with MediaSource: a stop before the playlist

// The destroyed hls.js reports nothing more: the play never settles.
async function aStopBeforeThePlaylist() {
    const t = videoPage(null, { mse: true });
    t.Hls.hold = true;
    let settled = false;
    t.player.play(videoInfo('v1', HLS)).then(() => { settled = true; }, () => { settled = true; });
    await turns();
    t.since();
    await t.player.stop(false);
    t.Hls.instances[0].manifest();
    t.Hls.instances[0].fail({ type: 'networkError', fatal: true, response: { code: 0 } });
    await turns();
    pinned('video, HLS: a stop before the playlist: \'stopped\', and the play never settles', [settled, t.since().filter(l => l.startsWith('player')), t.element().paused],
        [false, ['player stopped'], true]);
}

// ---- a browser with MediaSource: hls.js's errors

// H 270-336. Before the start the first is the play's rejection. After it too: 12.4 never drops its reject once the play
// has begun, so the first error is lost, and only the next reaches the player's 'error'.
async function hlsErrors() {
    const http = { type: 'networkError', response: { code: 503 } };
    const before = async data => {
        const t = page(null, { mse: true });
        t.Hls.hold = true;
        let outcome = 'waiting';
        t.player.play(streamInfo('s1', { url: HLS.url })).then(() => { outcome = 'played'; }, e => { outcome = `rejected with ${e}`; });
        await turns();
        const hls = t.Hls.instances[0];
        hls.fail(data);
        await turns();
        return [outcome, hls.destroyed, hls.calls.join()];
    };
    pinned('HLS: an error before the start', [await before(http), await before({ type: 'networkError', fatal: true, response: { code: 0 } }),
        await before({ type: 'networkError', fatal: true }), await before({ type: 'otherError', fatal: true }), await before({ type: 'otherError', fatal: false })], [
        ['rejected with SERVER_ERROR', true, ''], ['rejected with NETWORK_ERROR', true, ''], ['waiting', false, 'startLoad'],
        ['rejected with undefined', true, ''], ['waiting', false, '']]);
    const t = page(null, { mse: true });
    const errors = [];
    t.Events.on(t.player, 'error', (e, info) => errors.push(info.type));
    await playing(t, { url: HLS.url });
    const hls = t.Hls.instances[0];
    hls.destroy = () => {}; // it goes on reporting, to see both
    hls.fail(http);
    const first = errors.length;
    hls.fail(http);
    hls.fail({ type: 'networkError', fatal: true, response: { code: 0 } });
    hls.fail({ type: 'otherError', fatal: true });
    pinned('HLS: errors after the start: the first is lost', [first, errors], [0, ['SERVER_ERROR', 'NETWORK_ERROR', 'FATAL_HLS_ERROR']]);
}

// ---- a browser with MediaSource: hls.js's recoveries

// H 77-110, A 379-390: a media error, hls.js's own or the element's decoding error, is recovered from; within 3 s, with
// the audio codec swapped; again within 3 s, it is the player's 'error'.
async function hlsRecoveries() {
    const t = page(null, { mse: true });
    const errors = [];
    t.Events.on(t.player, 'error', (e, info) => errors.push(info.type));
    await playing(t, { url: HLS.url });
    const hls = t.Hls.instances[0], media = { type: 'mediaError', fatal: true };
    hls.fail(media);
    const one = hls.calls.splice(0);
    t.media.fail(t.element(), 3);
    const two = hls.calls.splice(0);
    hls.fail(media);
    const three = [hls.calls.splice(0), errors.splice(0)];
    await sleep(3100);
    hls.fail(media);
    pinned('HLS: a media error recovered from, twice', [one, two, three, hls.calls, errors],
        [['recoverMediaError'], ['swapAudioCodec', 'recoverMediaError'], [[], ['FATAL_HLS_ERROR']], ['recoverMediaError'], []]);
    const plain = page();
    await playing(plain);
    plain.media.fail(plain.element(), 3);
    pinned('no hls.js: a decoding error is the player\'s', plain.since().filter(l => l.startsWith('player error')), ['player error MEDIA_DECODE_ERROR']);
}

// ---- a browser with MediaSource: under the fake playbackManager

// A limit under the film's bitrate makes the server transcode over HLS: the stream changes to hls.js's, no stop heard.
async function hlsUnderTheManager() {
    const window = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://srv/web/index.html' }).window;
    const media = installFakeMedia(window);
    media.defaultDuration = 600;
    const Hls = makeHls(window), video = makeHtmlVideoPlayer(window, makeDeps(window, null, { profile: PROFILE }), { hls: Hls });
    const pm = makePlaybackManager(window, null, { players: [video], errorDelay: 0 });
    await pm.play({ items: [movie('v1')] });
    await turns();
    const direct = [pm.playMethod(video), Hls.instances.length];
    media.advance(window.document.querySelector('video'), 60);
    pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 3000000 });
    await turns(40);
    pinned('video under the manager: a limit changes the stream to HLS', [direct, pm.playMethod(video), Hls.instances.length, video._hlsPlayer === Hls.instances[0], pm.changes[0].ticks, pm.stops.length, pm.isPlaying()],
        [['DirectPlay', 0], 'Transcode', 1, true, 600000000, 0, true]);
}

// ---- the video player: its tracks

// V 2016-2023 and 896-934: the element's audioTracks, which only some browsers have. V 668-674, 1741-1744: the subtitles'
// setters read the play's media source.
async function videoTracks() {
    const t = videoPage();
    const none = t.player.canSetAudioStreamIndex();
    const mediaSource = { Id: 'v1', MediaStreams: [{ Type: 'Video', Index: 0 }, { Type: 'Audio', Index: 1 }, { Type: 'Audio', Index: 2 }, { Type: 'Audio', Index: 4 }] };
    await t.player.play(videoInfo('v1', { mediaSource }));
    const plain = t.player.canSetAudioStreamIndex();
    t.player.setAudioStreamIndex(2); // no audioTracks: nothing to do
    t.element().audioTracks = [{ enabled: true }, { enabled: false }, { enabled: false }];
    const enabled = index => { t.player.setAudioStreamIndex(index); return t.element().audioTracks.map(a => a.enabled); };
    pinned('video: an audio track, by its place among the audio streams (12.4: an unknown one is the last)', [none, plain, t.player.canSetAudioStreamIndex(), enabled(2), enabled(1), enabled(9)],
        [false, false, true, [false, true, false], [true, false, false], [false, false, true]]);
    // V 882-894: a codec that the player's last profile does not take has no place
    await t.player.getDeviceProfile(movie('v1'));
    mediaSource.Container = 'mov,mp4';
    ['h264', 'aac', 'dts', 'AAC'].forEach((codec, i) => { mediaSource.MediaStreams[i].Codec = codec; });
    pinned('video: an audio track, past one the profile does not take', enabled(4), [false, true, false]);
    mediaSource.MediaStreams[3].Codec = 'ac3';
    pinned('video: one supported audio stream: left to the element', enabled(1), [false, true, false]);
    mediaSource.MediaStreams.forEach(s => { s.Codec = ''; });
    enabled(9);
    mediaSource.MediaStreams.length = 2;
    pinned('video: one audio stream: left to the element', enabled(1), [false, false, true]);
    t.player.setSubtitleStreamIndex(-1);
    t.player.setSecondarySubtitleStreamIndex(-1);
    await t.player.stop(false);
    const after = ['setSubtitleStreamIndex', 'setSecondarySubtitleStreamIndex'].map(name => {
        try {
            t.player[name](-1);
            return 'nothing thrown';
        } catch (e) {
            return e.name;
        }
    });
    pinned('video: subtitles set with nothing loaded: 12.4\'s TypeError', after, ['TypeError', 'TypeError']);
}

// ---- the video player: the wait before its element gets a source

// V 516-521: play() has its element, then waits on updateVideoUrl (V 468-499), then gives the element its source. The
// player holds nothing of the new play yet: a stop inside the wait finds an element without a source, and the play goes
// on after it, on the element it had. waitingPage() is a page with the waits it holds, each { streamInfo, go, fail }.
function waitingPage(options) {
    const waits = [];
    const t = videoPage(null, Object.assign({ updateVideoUrl: streamInfo => new Promise((go, fail) => { waits.push({ streamInfo, go, fail }); }) }, options));
    return Object.assign(t, { waits });
}

async function theWaitBeforeTheSource() {
    const t = waitingPage();
    let played = false;
    const info = videoInfo('v1');
    t.player.play(info).then(() => { played = true; });
    await turns();
    const waiting = [t.waits.length, t.waits[0].streamInfo === info, played, !!t.element(), t.element().getAttribute('src'), t.player.currentSrc()];
    info.url = 'http://srv/videos/v1/live.m3u8'; // as updateVideoUrl leaves the playlist it fetched (V 491)
    t.waits[0].go();
    await turns();
    pinned('video: the wait before the source: the element is there without one, then plays the address the wait left', [waiting, played, t.element().getAttribute('src'), t.element().paused],
        [[1, true, false, true, null, null], true, 'http://srv/videos/v1/live.m3u8', false]);
    const failed = waitingPage();
    failed.player.play(videoInfo('v1'));
    await turns();
    failed.waits[0].fail(new Error('503'));
    await turns();
    pinned('video: a wait that fails: it plays all the same (V 492-496)', [failed.element().getAttribute('src'), failed.element().paused], ['http://srv/Videos/v1/stream.mp4?Static=true', false]);
}

// ---- the video player: a stop, and the next play, inside that wait

async function aStopInsideTheWait() {
    const t = waitingPage();
    t.player.play(videoInfo('v1'));
    await turns();
    const out = t.element();
    await t.player.stop(true);
    await turns();
    const stopped = [t.since().filter(l => l.startsWith('player')), out.isConnected, t.player.currentSrc()];
    t.waits[0].go();
    await turns();
    pinned('video: a stop(true) inside the wait: \'stopped\', then the play goes on out of the page', [stopped, out.getAttribute('src'), out.paused, t.element()],
        [[['player stopped'], false, null], 'http://srv/Videos/v1/stream.mp4?Static=true', false, null]);
    const next = waitingPage();
    next.player.play(videoInfo('v1'));
    await turns();
    const first = next.element();
    await next.player.stop(true);
    next.player.play(videoInfo('v2'));
    await turns();
    const both = next.waits.length;
    next.waits[1].go();
    await turns();
    const second = next.element();
    next.waits[0].go();
    await turns();
    pinned('video: the next play begun inside the wait: both elements play, the player\'s address the ended one\'s',
        [both, second !== first, first.isConnected, first.paused, second.paused, second.getAttribute('src'), next.player.currentSrc()],
        [2, true, false, false, false, 'http://srv/Videos/v2/stream.mp4?Static=true', 'http://srv/Videos/v1/stream.mp4?Static=true']);
}

// ---- the video player: the same through hls.js

// V 605: the ended load, going on, destroys the hls.js the player holds, which is the next item's, and leaves its own
// (V 582), which feeds the element out of the page.
async function theWaitThroughHls() {
    const t = waitingPage({ mse: true });
    t.player.play(videoInfo('v1', HLS));
    await turns();
    const none = t.Hls.instances.length, first = t.element();
    await t.player.stop(true);
    t.player.play(videoInfo('v2', HLS));
    await turns();
    t.waits[1].go();
    await turns();
    const second = t.element(), before = [t.Hls.instances.length, t.Hls.instances[0].media === second, second.paused];
    t.waits[0].go();
    await turns();
    const [own, ended] = t.Hls.instances;
    pinned('video, HLS: the next play begun inside the wait: the ended load destroys its hls.js, and leaves its own', [none, before, own.destroyed, t.player._hlsPlayer === ended, ended.media === first, first.isConnected],
        [0, [1, true, false], true, true, true, false]);
}

// ---- the run

const SECTIONS = [stopTrueFades, nothingPassedOnWhileFading, aFadeCutShort, destroyBeforeAnyPlay, noFadeOnATv, aStartPosition,
    aRefusedPlay, aPlayWhoseSourceFails, theElementsErrors, thePagesOwnElement, underTheManager, videoStopFalseTwice, videoStopTrueDestroys,
    videoFullscreenOrNot, videoSavedVolume, videoSupports, bothPlayersUnderTheManager, whatIsTheirOwn, normalization, videoFlv,
    theHeadRequest, aStopDuringTheHead, hlsPlays, aStopBeforeThePlaylist, hlsErrors, hlsRecoveries, hlsUnderTheManager, videoTracks,
    theWaitBeforeTheSource, aStopInsideTheWait, theWaitThroughHls];

run(async () => {
    for (const section of SECTIONS) {
        try {
            await section();
        } catch (e) {
            check(section.name + ' runs to its end', false, (e && e.stack) || e);
        }
    }
});
