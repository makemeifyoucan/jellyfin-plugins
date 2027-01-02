// ================================================================ fixture: the queue moving on, and a Stop meanwhile
'use strict';
const { followed, sleep, turns, until, wait } = require('./run');
const { appliedCount, checksOf } = require('./checks');
const { filmItem, jellyfinPlayback, liveChannels, songItem } = require('./playback');

// jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) with a queue playing: songs(n) or films(n).
// An item on its way waits for the server's answer: answer() lets the oldest go, as far as its start; settle()
// answers every one, the ones that follow too. next(): the now-playing bar's Next (naming the current player).
// previous(): its Previous. ends(): the song playing ends by itself, as far as Jellyfin's own nextTrack: finishes(),
// then the user answered (goesOn()). reached: the nextTrack and previousTrack calls that reached Jellyfin; loads():
// the items handed to a player; place(): the queue's place, from 0.
// opts.other: Jellyfin's audio player is another plugin's; opts.book: another plugin's player takes the books; opts.syncPlay: in a SyncPlay group; opts.moves: a
// Jellyfin that moves the queue's place as Next is pressed; opts.errorDelay: how long Jellyfin waits before it
// handles a failed play (100 ms in 12.4), 0 if not given.
// tap(i): the queue's entry i picked. press(keys): Next or Previous by the bar (N, P) or by a key, which names no player (n, p), 20 ms apart.
const PRESSES = { N: pm => pm.nextTrack(pm.getCurrentPlayer()), P: pm => pm.previousTrack(pm.getCurrentPlayer()), n: pm => pm.nextTrack(), p: pm => pm.previousTrack() };
async function nextTwices(fixes, opts = {}) {
    const starts = [];
    let reached = 0;
    const t = await jellyfinPlayback(fixes, {
        pm: { hold: ['playbackInfo', 'user'], errorDelay: opts.errorDelay || 0 },
        players: opts.other ? p => [p.another('otherplayer'), p.video] : opts.book ? p => [Object.assign(p.another('otherbooks'), { canPlayItem: item => item.Type === 'AudioBook' }), p.audio, p.video] : undefined,
        made: pm => {
            if (opts.made) { opts.made(pm); }
            for (const name of ['nextTrack', 'previousTrack']) {
                const move = pm[name];
                pm[name] = function () {
                    reached++;
                    const queue = pm._playQueueManager;
                    const item = name === 'nextTrack' ? (queue.getNextItemInfo() || {}).item : queue.getPlaylist()[queue.getCurrentPlaylistIndex() - 1];
                    const answer = move.apply(this, arguments);
                    if (opts.moves && item) { queue.setPlaylistState(item.PlaylistItemId); }
                    return answer;
                };
            }
        }
    });
    const pm = t.pm;
    if (opts.syncPlay) { pm.syncPlayEnabled = true; }
    t.w.Events.on(pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id));
    const list = (make, n) => Array.from({ length: n }, (x, i) => make(i + 1));
    const answer = async () => {
        await until(() => pm.held('playbackInfo'), 30000);
        const before = starts.length;
        pm.release('playbackInfo');
        await until(() => starts.length > before, 5000);
        await turns();
    };
    const settle = async () => {
        for (;;) {
            await wait(50);
            if (!pm.held('playbackInfo')) { return; }
            await answer();
        }
    };
    const loads = () => t.played().join(), place = () => pm.getCurrentPlaylistIndex();
    return Object.assign(t, {
        starts, answer, settle, loads, place,
        songs: n => list(i => songItem('song' + i), n), films: n => list(i => filmItem('film' + i), n),
        playing: async (items, startIndex) => { pm.play({ items, startIndex }); await answer(); },
        next: () => pm.nextTrack(pm.getCurrentPlayer()), previous: () => pm.previousTrack(pm.getCurrentPlayer()),
        tap: i => pm.setCurrentPlaylistItem(pm._playQueueManager.getPlaylist()[i].PlaylistItemId, pm.getCurrentPlayer()),
        press: async keys => { for (const key of keys) { PRESSES[key](pm); await wait(20); } },
        finishes: async () => { t.media.finish(t.audio._mediaElement); await until(() => pm.held('user'), 30000); },
        goesOn: async () => { pm.release('user'); await wait(50); },
        ends: async () => { await t.finishes(); await t.goesOn(); },
        reached: () => reached,
        detail: () => 'starts ' + starts.join() + '; loads ' + loads() + '; place ' + place() + '; reached ' + reached + '; applied ' + appliedCount(t.w, 'next-twice') + '; checks ' + checksOf(t) + '; failed ' + t.w.__webClientFixes.failed.join()
    });
}

const quiet = t => !t.w.__webClientFixes.failed.length;

const THEME_PLAY = { aspectRatio: 'cover', fullscreen: false, enableRemotePlayers: false }; // themeMediaPlayer.js playThemeMedia's options

// jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) as the queue moves on from an item playing.
// kind: 'audio' (two songs), 'video' (two episodes), 'mix' (a film, then a song) or 'book' (a book in another
// plugin's player, book, then a song in Jellyfin's audio player). The first item plays; from then on each wait is
// the test's to end, in 12.4's order:
// - ends(): the item playing ends (its player's 'stopped': onPlaybackStopped names the next item and asks for the
//   user); user(): that answer, and nextTrack. nextTrack() is Next, pick(item) a pick: playbackManager.play.
// - precheck(): with opts.precheck, the answer to playInternal's checks before onPlaybackChanging (the gate
//   precheck); without, they are answered within the turn.
// - fade(): the audio player's 0.6 s fade-out is over (a Stop while it holds a song, or onPlaybackChanging's stop
//   for another player's item): it holds nothing.
// - fetch(): the server's answer before the player's play (the gate playbackInfo); probe(): the answer to the
//   audio player's HEAD request, which sets its source; load(): the file the element waits for arrives.
// - stop(): playbackManager.stop() (stopAnswer: its answer).
// opts.other: the songs play in another plugin's player; opts.ownQueue: in one of Jellyfin's with a queue of its
// own (getPlaylist, as the Android app's ExoPlayer), which playbackManager hands the list and never makes current;
// opts.appVideo: the Android app's page, its video player (exo) taking the films the same way; opts.fixedStop: the
// audio player fires 'stopped' even holding nothing (as a Jellyfin without the bug would); opts.bookHears: the
// book's player does (as DogEar's own fix for a stop between two items has it).
// opts.registered: the players registered once the fixes are there (jellyfinPlayback).
// opts.themed: the first item is jellyfin-web's theme media, the second queued behind it (Add to queue).
// The browser is one where hls.js may play a stream (jellyfinPlayback's hls), the only kind where the audio player
// sends that HEAD request. <player>.plays: the plays that reached it since the first item; src(player): the source
// its element holds; step(fn): fn, then what follows it with no wait of the test's; atOnce(fn): fn with no timer
// after it.
async function nextStops(fixes, kind, opts = {}) {
    const spinner = { shown: false, show() { this.shown = true; }, hide() { this.shown = false; } };
    const heads = [];
    let book = null, songs = null, counted = null, held = false;
    const t = await jellyfinPlayback(fixes, {
        app: !!opts.appVideo, hls: true, registered: opts.registered,
        before: win => { win.Loading = spinner; },
        head: () => (held ? new Promise(resolve => heads.push(resolve)) : sleep(0).then(() => 'audio/mpeg')),
        pm: { loading: spinner },
        players: p => {
            songs = p.audio;
            if (opts.other) { songs = p.another('otheraudioplayer'); }
            if (opts.ownQueue) { songs = Object.assign({}, p.exo, { played: [], canPlayMediaType: mediaType => mediaType === 'Audio', canPlayItem: () => true }); }
            book = Object.assign(p.another('dogearplayer'), { name: 'DogEar', canPlayItem: item => /^book/.test(item.Id) });
            counted = [book, songs, p.video].concat(opts.appVideo ? [p.exo] : []);
            counted.forEach(player => { const play = player.play; player.plays = 0; player.play = function () { player.plays++; return play.apply(this, arguments); }; });
            return counted;
        }
    });
    const { pm, w, media, video: paged } = t, films = opts.appVideo ? t.exo : paged;
    if (opts.fixedStop) { firesEmpty(w, t.audio); }
    if (opts.bookHears) { firesEmpty(w, book); }
    const items = {
        audio: [songItem('song1'), songItem('song2')],
        video: [filmItem('ep1'), filmItem('ep2')],
        mix: [filmItem('film1'), songItem('song1')],
        book: [songItem('book1'), songItem('song1')]
    }[kind];
    const playerFor = item => (/^book/.test(item.Id) ? book : item.MediaType === 'Video' ? films : songs);
    pm.play(opts.themed ? Object.assign({ items: [items[0]] }, THEME_PLAY) : { items: items.slice() }).catch(() => {});
    if (opts.ownQueue) { await until(() => songs.played.length > 0); } else { await t.started(0); }
    if (opts.themed) { pm.queue({ items: [items[1]] }); }
    const playing = opts.ownQueue ? null : t.lastElement();
    // From here on, each wait is the test's to end.
    held = true;
    media.defaultDuration = undefined;
    ['user', 'precheck', 'playbackInfo'].forEach(gate => pm.hold(gate));
    counted.forEach(player => { player.plays = 0; });
    // A step, and what follows it with no wait of the test's: promises, timers of no delay (the fix's, an
    // element's events), and, without opts.precheck, playInternal's checks, answered within the turn as 12.4's
    // bitrate test answers from its cache (bitrateTest.ts v12.4 204-209).
    const passChecks = () => { while (!opts.precheck && pm.held('precheck')) { pm.release('precheck'); } };
    const step = (fn = () => {}) => { fn(); return followed(passChecks); };
    // Jellyfin's video player keeps its element to itself: the page's last video element.
    const elementOf = player => player._mediaElement || (player === paged && t.elements().filter(el => el.tagName === 'VIDEO').pop());
    const src = player => { const el = elementOf(player); return (el && el.getAttribute('src')) || null; };
    const { startedItems, stoppedItems } = t;
    const stops = () => pm.stops.filter(info => !info.nextItem).length;
    return Object.assign(t, {
        audio: songs, video: films, book, next: playerFor(items[1]), spinner, src, startedItems, stoppedItems, stops,
        step,
        atOnce: fn => { fn(); return turns(); }, // with no timer after it: what a test times against the fade-out
        ends: () => step(() => media.finish(playing)),
        user: () => step(() => pm.release('user')),
        fetch: () => step(() => pm.release('playbackInfo')),
        probe: last => step(() => (last ? heads.pop() : heads.shift())('audio/mpeg')), // the first asked, or the last
        load: () => step(() => media.metadata(t.loading().pop(), 180)),
        stop: () => step(() => { t.stopAnswer = pm.stop(); }),
        precheck: () => step(() => pm.release('precheck')),
        fade: async () => { await until(() => !src(songs), 30000); await step(); },
        nextTrack: () => step(() => pm.nextTrack()),
        pick: item => step(() => { pm.play({ items: [item] }).catch(() => {}); }),
        // Stopped as any Stop: one playbackstop naming no next item, the queue reset, nothing current, nothing loaded
        // or reported playing after the first item, no spinner.
        stopped: () => stops() === 1 && !pm.playlist.length && !pm._currentPlayer && !counted.some(src) && startedItems() === items[0].Id && !spinner.shown
    });
}

const nextStopDetail = t => `stops ${t.stops()} queue ${t.pm.playlist.length} current ${t.pm._currentPlayer && t.pm._currentPlayer.id} src ${t.src(t.audio) || t.src(t.video)} starts ${t.startedItems()} stopped ${t.stoppedItems()} spinner ${t.spinner.shown}`;

// A Stop while a first item loads, with no player current (jellyfinPlayback: 12.4's playbackManager, a fresh page).
// firstStop(fixes, opts): opts.film plays a film, else a song; opts.slow holds the element's load, so that the
// player's play is under way until arrive(). fetched(): the server's answer before the player's play (the gate
// playbackInfo, held from the start). startedItems(): the start reports' items. opts.converted: the songs are
// converted ones, played through hls.js. opts.app: the Android app's page, its own player (exo) taking the films.
// opts.registered: the players registered once the fixes are there (jellyfinPlayback); opts.players: its players.
// opts.pm: more of playbackManager's options (intros).
// spinner: jellyfin-web's (shown: whether it turns).
async function firstStop(fixes, opts = {}) {
    const spinner = { shown: false, show() { this.shown = true; }, hide() { this.shown = false; } };
    const t = await jellyfinPlayback(fixes, Object.assign({ made: opts.made, updateVideoUrl: opts.updateVideoUrl, registered: opts.registered, before: win => { win.Loading = spinner; win.Dashboard = { showLoadingMsg: () => spinner.show(), hideLoadingMsg: () => spinner.hide() }; }, pm: Object.assign({ loading: spinner }, opts.pm) },
        opts.app ? { app: true, players: p => [p.audio, p.video, p.exo] } : {}, opts.players ? { players: opts.players } : {}, opts.head ? { hls: true, head: opts.head } : {}, opts.converted ? { hls: true, head: () => Promise.resolve('application/x-mpegurl') } : {}));
    t.spinner = spinner;
    t.pm.hold('playbackInfo');
    if (opts.slow) {
        t.media.defaultDuration = undefined;
    }
    t.item = opts.film ? filmItem('film1') : songItem('song1');
    t.pick = (item = t.item, more) => { const n = t.pm.held('playbackInfo'); t.pm.play(Object.assign({ items: [item] }, more)).catch(() => {}); return until(() => t.pm.held('playbackInfo') > n, 30000); };
    t.fetched = async () => { t.pm.release('playbackInfo'); await followed(); };
    t.element = () => Array.from(t.w.document.querySelectorAll('audio, video')).find(e => e.getAttribute('src')) || null;
    t.arrive = async () => { t.media.metadata(t.element(), 180); await followed(); };
    // Every file an element waits for arrives, those of loads begun meanwhile too.
    t.arriveAll = async () => { for (let i = 0; i < 3; i++) { await followed(); t.elements().filter(el => el.getAttribute('src') && el.readyState === 0).forEach(el => t.media.metadata(el, 180)); } await followed(); };
    t.faded = async () => { await until(() => !t.element(), 30000); await followed(); }; // a Stop's fade-out over: the element emptied
    t.plays = () => { const el = t.element(); return !!el && !el.paused; };
    t.leftAlone = () => t.plays() && !appliedCount(t.w, 'next-stop') && !checksOf(t); // left to play, nothing counted or judged
    // Makes what the audio player (or player) is handed next a live stream's, as the server's PlaybackInfo does for a channel.
    // Called after the pick: over the fix's wrapper, put there at the pick.
    t.goLive = (player = t.audio) => { t.ends = liveChannels(t, [player]).ends; };
    t.detail = () => `started ${t.startedItems()} plays ${t.plays()} current ${!!t.pm.getCurrentPlayer()} spinner ${spinner.shown} counted ${appliedCount(t.w, 'next-stop')} checks ${checksOf(t)} failed ${t.w.__webClientFixes.failed}`;
    return t;
}

// firstStop for a film (film1) with an intro before it (film0).
const introFilm = (fixes, more) => firstStop(fixes, Object.assign({ slow: true, film: true, registered: true, pm: { intros: () => [filmItem('film0')] } }, more));

// The same, the film's one item pressed twice, both presses waiting before the players are asked about them (the
// gate precheck, held: release it once for each press).
async function introTwice(fixes) {
    const t = await introFilm(fixes);
    t.pm.hold('precheck');
    t.pm.play({ items: [t.item] }).catch(() => {}); t.pm.play({ items: [t.item] }).catch(() => {});
    await until(() => t.pm.held('precheck') > 1, 30000);
    return t;
}

// A play of items (more: the rest of its options) held before playbackManager asks its players about the first of them.
async function heldBeforeAsked(t, items = [t.item], more) {
    t.pm.hold('precheck');
    t.pm.play(Object.assign({ items }, more)).catch(() => {});
    await until(() => t.pm.held('precheck') > 0, 30000);
}

// Every play waiting before the players are asked, then for the server's answer, let on (no file comes yet).
async function letOn(t) {
    t.pm.unhold('precheck');
    while (t.pm.held('precheck')) { t.pm.release('precheck'); await followed(); }
    while (t.pm.held('playbackInfo')) { await t.fetched(); }
}

// players (jellyfinPlayback's option): the video player's play waits for come(), as the page's first <video> waits for
// the player's style sheet (htmlVideoPlayer/plugin.js v12.4 1803-1806).
function sheetHeld() {
    let come = null;
    const waits = new Promise(resolve => { come = resolve; });
    return { come: () => come(), players: p => { const play = p.video.play; p.video.play = function (s) { return waits.then(() => play.call(this, s)); }; return [p.audio, p.video]; } };
}

// players (as sheetHeld's): the video player's play of item id begins, and answers only once answer() is called, if ever
// (hls.js's, once ended, never does). Loaded again, it answers as any.
function unanswered(id) {
    let answer = null;
    return { answer: () => answer(), players: p => {
        const play = p.video.play;
        p.video.play = function (s) {
            const played = play.apply(this, arguments);
            return s.item.Id === id && s.resetSubtitleOffset !== false ? new Promise(resolve => { answer = resolve; }) : played;
        };
        return [p.audio, p.video];
    } };
}

// A player whose stop fires 'stopped' holding nothing too, as a Jellyfin without the bug would.
function firesEmpty(w, player) {
    const stop = player.stop;
    player.stop = function () {
        if (player._currentSrc) { return stop.apply(this, arguments); }
        w.Events.trigger(player, 'stopped', [{ src: null }]);
        return w.Promise.resolve();
    };
}

module.exports = { firesEmpty, nextTwices, quiet, THEME_PLAY, nextStops, nextStopDetail, firstStop, introFilm, introTwice, heldBeforeAsked, letOn, sheetHeld, unanswered };
