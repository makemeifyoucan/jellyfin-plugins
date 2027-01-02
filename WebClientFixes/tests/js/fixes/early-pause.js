// ================================================================ early-pause (not reported)
'use strict';
const {
    appliedCount, appliedDetails, bitrate, cases, EITHER, elementTurns, filmItem, jellyfinPlayback, nextStopDetail, nextStops,
    settle, songItem, streamChanges, test, turns, until
} = require('../shared');

// jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) where a Pause meets an item on its way: the
// audio and the video player, and book, another plugin's, which takes the items marked book; all registered once
// the fixes are there. play(items) sets the queue and plays its first item; nextTrack, previousTrack and
// setCurrentPlaylistItem play another of it. An item on its way waits for the server's answer (fetch(): then its
// stream is its player's and handed to the player's play), then its element loads until load() lets it play, or
// load('fail') has the browser refuse the source: a video's failed play is retried 100 ms later as a reload.
// arrive(): both. ends(player): its item ends, as far as playbackManager's playbackstop; the next item waits for
// user(). changes(player): a quality change while the item plays, as far as the reload handed to the player.
// opts.refused: the browser refuses every play (NotAllowedError, which Jellyfin takes for a success, the element
// left paused). opts.firefox: an element whose play fails isn't paused by it. opts.syncPlay: in a SyncPlay group.
// opts.wrapped: 'before' or 'after', another plugin's wrappers of the three commands (marked __otherPause), put on
// before the script finds playbackManager or after.
// For the checks: pm.starts, each start as playbackManager announced it (the item, and paused or playing); on each
// player, quiet (its element paused, or none), pauses (calls of its pause) and asked (the script's own calls of its
// paused);
// pm.pause answers 'paused', which Jellyfin's doesn't, to show the answer kept.
const EARLY_COMMANDS = ['pause', 'unpause', 'playPause'];
async function earlyPauses(fixes, opts = {}) {
    const sent = [], starts = [], handed = [];
    let book = null, elementOf = null;
    const other = (pm, name) => { const below = pm[name]; pm[name] = Object.assign(function () { sent.push(name); return below.apply(this, arguments); }, { __otherPause: true }); };
    const t = await jellyfinPlayback(fixes, {
        profile: EITHER, registered: true, pm: { hold: ['playbackInfo', 'user'], errorDelay: 100 },
        before: win => {
            // a play() ended by a pause() rejects, which Jellyfin's unpause leaves uncaught: a browser only logs it
            const play = win.HTMLMediaElement.prototype.play;
            win.HTMLMediaElement.prototype.play = function () { const answer = play.apply(this, arguments); answer.catch(() => {}); return answer; };
        },
        players: p => {
            book = p.another('otherplayer');
            book.canPlayItem = item => !!item.book;
            const list = [book, p.audio, p.video];
            list.forEach(player => {
                const { play, pause, paused } = player;
                Object.assign(player, { pauses: 0, asked: 0 });
                player.play = function (streamInfo) { handed.push(streamInfo); return play.apply(this, arguments); };
                player.pause = function () { player.pauses++; return pause.apply(this, arguments); };
                // by the script itself (its code is eval'd in setup), not by Jellyfin, which asks for every state it reads
                player.paused = function () { if (/eval at setup/.test(new Error().stack.split('\n')[2])) { player.asked++; } return paused.apply(this, arguments); };
                Object.defineProperty(player, 'quiet', { get: () => { const el = elementOf(player); return !el || el.paused; } });
            });
            return list;
        },
        made: pm => {
            const pause = pm.pause;
            pm.pause = function () { pause.apply(this, arguments); return 'paused'; };
            if (opts.wrapped === 'before') { EARLY_COMMANDS.forEach(name => other(pm, name)); }
        }
    });
    const pm = t.pm, ev = t.w.Events;
    elementOf = player => (player === t.video ? t.doc.querySelector('video') : player._mediaElement);
    t.media.defaultDuration = undefined;
    if (opts.refused) { t.media.playRejects = 'NotAllowedError'; }
    if (opts.firefox) { t.media.pausesFailedPlay = false; }
    if (opts.syncPlay) { pm.syncPlayEnabled = true; }
    if (opts.wrapped === 'after') { EARLY_COMMANDS.forEach(name => other(pm, name)); }
    pm.starts = starts;
    ev.on(pm, 'playbackstart', (e, player, state) => starts.push(state.NowPlayingItem.Id + (state.PlayState.IsPaused ? ' paused' : ' playing')));
    let stops = 0;
    ev.on(pm, 'playbackstop', () => { stops++; });
    const song = n => songItem('song' + n), film = n => filmItem('film' + n);
    const playerFor = item => (item.book ? book : item.MediaType === 'Video' ? t.video : t.audio);
    const loading = t.loading;
    // act(), then until count() has grown, and what follows that with no timer.
    const more = async (count, act) => {
        const before = count();
        if (act) { act(); }
        await until(() => count() > before, 30000);
        await turns();
    };
    const handedCount = () => handed.length, stopCount = () => stops;
    const fetch = async () => {
        await until(() => pm.held('playbackInfo'), 30000);
        await more(handedCount, () => pm.release('playbackInfo'));
    };
    const load = async (how = 'ok') => {
        if (how === 'fail') { // the play refused at once: no timer passes before the retry's 100 ms begin
            loading().forEach(el => t.media.fail(el, 4));
            await turns();
            return;
        }
        loading().forEach(el => t.media.metadata(el, 180));
        await elementTurns();
    };
    const user = async () => { await until(() => pm.held('user'), 30000); pm.release('user'); await turns(); };
    const arrive = async () => { await fetch(); await load(); };
    const playing = async items => { pm.play({ items }); await arrive(); };
    const ends = player => more(stopCount, () => t.media.finish(elementOf(player)));
    const changes = player => more(handedCount, () => pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player));
    // ask(), then Jellyfin's stop of the player before (a few timers after the ask, the item still on its way): a
    // command after it finds that player with no stream.
    const gone = ask => more(stopCount, ask);
    const retried = () => more(handedCount);
    const count = () => appliedCount(t.w, 'early-pause');
    const entry = index => pm._playQueueManager.getPlaylist()[index].PlaylistItemId; // the queue's name for an item, which setCurrentPlaylistItem takes
    return Object.assign(t, { book, playerFor, sent, song, film, entry, fetch, load, user, playing, arrive, ends, changes, gone, retried, count });
}
// What the fix leaves as Jellyfin has it, each with the fix on and off.
test('early-pause', async check => {
    const both = (name, play, ok, opts) => cases(check, f => earlyPauses(f, opts), play, [[name, [['early-pause']], ok], [name + ' (off)', ['f='], ok]], r => `${r.pm.starts} ${r.count()} ${r.answer} ${r.book.pauses}/${r.book.asked}`);
    await Promise.all([
        both('early-pause: no Pause: the item plays, its player never paused, nothing counted', async r => { r.pm.play({ items: [r.song(1)] }); await r.arrive(); },
            r => r.pm.starts.join() === 'song1 playing' && !r.audio.quiet && r.audio.pauses === 0 && r.count() === 0),
        both('early-pause: Play/Pause twice as a first item loads: it plays', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.playPause(); r.pm.playPause(); await r.arrive(); },
            r => !r.audio.quiet && r.count() === 0),
        both('early-pause: a Pause, then Next, Previous or a pick from the queue: the new item plays', async r => {
            await r.playing([r.song(1), r.song(2), r.song(3)]);
            for (const ask of [() => r.pm.nextTrack(), () => r.pm.previousTrack(), () => r.pm.setCurrentPlaylistItem(r.entry(2))]) {
                r.pm.pause();
                ask();
                await r.arrive();
            }
        }, r => r.pm.starts.join() === 'song1 playing,song2 playing,song1 playing,song3 playing' && r.count() === 0),
        both('early-pause: a paused song, Next, then the bar\'s button (it shows Play): the next song plays', async r => {
            await r.playing([r.song(1), r.song(2)]);
            r.pm.pause(r.audio);
            await r.gone(() => r.pm.nextTrack());
            r.pm.playPause(r.audio);
            await r.arrive();
        }, r => r.pm.starts[1] === 'song2 playing' && !r.audio.quiet && r.count() === 0),
        both('early-pause: the bar\'s button after a song\'s end (it shows Play): the next song plays', async r => {
            await r.playing([r.song(1), r.song(2)]);
            await r.ends(r.audio);
            r.pm.playPause(r.audio);
            await r.user();
            await r.arrive();
        }, r => r.pm.starts[1] === 'song2 playing' && !r.audio.quiet && r.count() === 0),
        both('early-pause: a play the browser refuses (the element paused): not paused again, nothing counted', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.pause(); await r.arrive(); },
            r => r.pm.starts.join() === 'song1 paused' && r.audio.pauses === 0 && r.count() === 0, { refused: true }),
        both('early-pause: in a SyncPlay group: a Pause as an item loads is left to SyncPlay', async r => { r.pm.play({ items: [r.song(1)] }); r.pm.pause(); await r.arrive(); },
            r => !r.audio.quiet && r.audio.pauses === 0 && r.count() === 0, { syncPlay: true }),
        both('early-pause: a Pause naming another plugin\'s player, or another player than the current one: not for the item on its way', async r => {
            r.pm.play({ items: [r.song(1)] });
            r.pm.pause(r.book);
            await r.arrive();
            r.pm.play({ items: [r.film(1)] });
            r.pm.pause(r.video);
            await r.arrive();
        }, r => r.pm.starts.join() === 'song1 playing,film1 playing' && r.count() === 0),
        both('early-pause: another plugin\'s player current: its Pause reaches it as Jellyfin sends it, and it is never asked whether it is paused', async r => {
            await r.playing([Object.assign(r.song(1), { book: true }), r.song(2)]);
            r.answer = r.pm.pause();
            r.pm.playPause();
            r.pm.nextTrack();
            r.pm.pause();
            await r.arrive();
        }, r => r.answer === 'paused' && r.book.pauses === 2 && r.book.asked === 0 && r.pm.starts[1] === 'song2 playing' && r.count() === 0)
    ]);
});
test('early-pause', async check => {
    // Rules 3 and 4: a Pause as an item loads, by pause or by Play/Pause, naming no player or, with none current,
    // the item's own; before the item is fetched or after. The item comes paused, the start reported paused,
    // counted once, and plays on when Play is pressed. Off: it plays (the bug the fix is for).
    const first = async (fixes, press, late, item) => {
        const r = await earlyPauses(fixes), played = r[item || 'song'](1), player = r.playerFor(played);
        r.pm.play({ items: [played] });
        if (late) { await r.fetch(); }
        press(r);
        await (late ? r.load() : r.arrive());
        r.came = r.pm.starts.join() + (player.quiet ? ' quiet' : ' sounding') + ' ' + player.pauses + ' ' + r.count();
        r.pm.unpause();
        return Object.assign(r, { player });
    };
    const fix = ['early-pause'], paused = 'song1 paused quiet 1 1';
    const [byPause, byToggle, named, late, film, off] = await Promise.all([first(fix, r => r.pm.pause()), first(fix, r => r.pm.playPause()), first(fix, r => r.pm.pause(r.audio)),
        first(fix, r => r.pm.pause(), true), first(fix, r => r.pm.pause(), false, 'film'), first('f=', r => r.pm.pause())]);
    check('early-pause: a Pause as a first song loads: it comes paused, the start reported paused, counted once', byPause.came === paused && /Pause came while it was loading \(htmlaudioplayer\)/.test(appliedDetails(byPause.w, 'early-pause')[0]), byPause.came);
    check('early-pause: ...by Play/Pause, by a Pause naming the song\'s player, and once the song is fetched: the same', [byToggle, late].every(r => r.came === paused) && named.came === 'song1 paused quiet 2 1',
        [byToggle, named, late].map(r => r.came).join(' | '));
    check('early-pause: ...a video: the same', film.came === 'film1 paused quiet 1 1', film.came);
    check('early-pause: ...Play pressed then: it plays on', [byPause, byToggle, film].every(r => !r.player.quiet && r.count() === 1));
    check('early-pause: off: the Pause is lost and the song plays (the bug the fix is for)', off.came === 'song1 playing sounding 0 0', off.came);
});
test('early-pause', async check => {
    // Rule 1: an ask sets pausedBefore from the player with an item in hand (so the bar's button after Next on a
    // playing song is a Pause), leaves it when the current player holds none (a second Next, which Jellyfin drops),
    // and sets it to no with no player current (after a queue's end; after another plugin's player let go).
    // The second Next is held before playbackManager acts on it (its first wait): 12.4 then drops it by cancelling
    // what plays, the first Next's song with it (the ledger's web-second-play-lost), which would hide the rule.
    const run = async play => { const r = await earlyPauses(['early-pause']); await play(r); return r; };
    const lettingGo = async r => {
        await r.playing([r.song(1)]);
        r.pm.pause();
        await r.gone(() => r.pm.play({ items: [Object.assign(r.song(2), { book: true })] }));
        await r.arrive();
        await r.gone(() => r.pm.play({ items: [r.song(3)] }));
        r.pm._currentPlayer = null; // that plugin lets its player go at the stop for another player's item
        r.pm.playPause();
        await r.arrive();
    };
    const [next, button, second, ended, letGo] = await Promise.all([
        run(async r => { await r.playing([r.song(1), r.song(2)]); await r.gone(() => r.pm.nextTrack()); r.pm.pause(); await r.arrive(); }),
        run(async r => { await r.playing([r.song(1), r.song(2)]); await r.gone(() => r.pm.nextTrack()); r.pm.playPause(r.audio); await r.arrive(); }),
        run(async r => { await r.playing([r.song(1), r.song(2), r.song(3)]); await r.gone(() => r.pm.nextTrack()); r.pm.hold('precheck'); r.pm.nextTrack(); r.pm.playPause(r.audio); await r.arrive(); r.waits = r.pm.held('precheck'); }),
        run(async r => {
            await r.playing([r.song(1)]);
            r.pm.pause();
            await r.ends(r.audio);
            r.pm.play({ items: [r.song(2)] });
            r.pm.playPause();
            await r.arrive();
        }),
        run(lettingGo)
    ]);
    check('early-pause: Next on a playing song, then a Pause, or the bar\'s button (it shows Pause): the next song comes paused', [next, button].every(r => r.pm.starts[1] === 'song2 paused' && r.audio.quiet && r.count() === 1) &&
        button.audio.asked > 0, // the count that "never asked" rests on does see the script's own questions
        [next, button].map(r => `${r.pm.starts} ${r.audio.asked}`).join(' | '));
    check('early-pause: ...a second Next meanwhile, which Jellyfin drops: the button still counts as Pause', second.pm.starts.join() === 'song1 playing,song2 paused' && second.count() === 1 && second.waits === 1, `${second.pm.starts} ${second.count()} ${second.waits}`);
    check('early-pause: no player current (a paused song\'s queue ended; another plugin\'s player let go): Play/Pause for the item picked counts as Pause', ended.pm.starts[1] === 'song2 paused' && letGo.pm.starts[2] === 'song3 paused' &&
        letGo.book.asked === 0, `${ended.pm.starts} | ${letGo.pm.starts} | ${letGo.book.asked}`);
});
test('early-pause', async check => {
    // Rule 2: a Pause between an item's end and the next one, which Jellyfin's own nextTrack doesn't drop, nor the
    // second playbackstop when the next item plays in another player.
    const gap = async (fixes, items, then = () => {}) => {
        const r = await earlyPauses(fixes), list = items(r), [from, to] = list.map(r.playerFor);
        await r.playing(list);
        await r.ends(from);
        r.pm.pause();
        then(r, from);
        await r.user();
        await r.arrive();
        return Object.assign(r, { to });
    };
    const songs = r => [r.song(1), r.song(2)], mixed = r => [r.song(1), r.film(2)];
    const [song, film, off] = await Promise.all([gap(['early-pause'], songs), gap(['early-pause'], mixed), gap('f=', songs)]);
    check('early-pause: a Pause between a song\'s end and the next song, or the next video: it comes paused, counted once', song.pm.starts[1] === 'song2 paused' && film.pm.starts[1] === 'film2 paused' && [song, film].every(r => r.to.quiet && r.count() === 1),
        song.pm.starts.join() + ' | ' + film.pm.starts.join());
    for (const fixes of ['early-pause', 'early-pause,next-stop,skipped-load,next-twice']) {
        const next = await gap(fixes.split(','), songs, (r, from) => r.pm.nextTrack(from));
        check('early-pause: ' + fixes + ': ...the user\'s Next after that Pause: the next song plays', next.pm.starts[1] === 'song2 playing' && !next.to.quiet, next.pm.starts.join());
    }
    check('early-pause: ...off: the next song plays', off.pm.starts[1] === 'song2 playing' && !off.to.quiet, off.pm.starts.join());
});
test('early-pause', async check => {
    // Rule 5: a video's first play that fails pauses nothing and is reported as Jellyfin does; its retry is the
    // start. Until then the fix takes Play/Pause for Play (with or without a Pause pressed before, noPause): the
    // failed element is paused, and Jellyfin's state says so (shows, below), as seen live in Chromium. The press
    // asks the failed element to play, which it can't, and the retry plays.
    // Firefox leaves the failed element not paused (opts.firefox), so the state says playing and the press is a Pause:
    // it pauses the failed element, and the retry comes paused.
    // A paused video whose quality is changed has its item in hand while it reloads: Next then, and the button (it
    // shows Pause) counts as Pause.
    const failing = async (fixes, press, { noPause, firefox } = {}) => {
        const r = await earlyPauses(fixes, { firefox });
        r.pm.play({ items: [r.film(1)] });
        if (!noPause) { r.pm.pause(); }
        await r.fetch();
        await r.load('fail');
        r.atFail = r.pm.starts.join() + ' ' + r.video.pauses + ' ' + r.count();
        r.shows = r.pm.getPlayerState(r.video).PlayState.IsPaused ? 'Play' : 'Pause';
        press(r);
        r.pressed = r.video.pauses;
        await r.retried(); // 100 ms later, as changeStream's reload
        await r.load();
        return r;
    };
    const press = r => r.pm.playPause(r.video);
    const [kept, off, toggled, alone, inFirefox, aloneInFirefox] = await Promise.all([failing(['early-pause'], () => {}), failing('f=', () => {}),
        failing(['early-pause'], press), failing(['early-pause'], press, { noPause: true }),
        failing(['early-pause'], press, { firefox: true }), failing(['early-pause'], press, { noPause: true, firefox: true })]);
    check('early-pause: a video\'s first play failing: nothing paused then; the retry comes paused, counted once', kept.atFail === 'film1 paused 0 0' && kept.video.quiet && kept.count() === 1, kept.atFail + ' ' + kept.count());
    const says = runs => runs.map(r => `${r.shows} ${r.pressed} ${r.video.quiet} ${r.count()}`).join(' | ');
    check('early-pause: ...Play/Pause before the retry (Jellyfin\'s state says paused, the press is Play): the retry plays', [toggled, alone].every(r => r.shows === 'Play' && r.pressed === 0 && !r.video.quiet && r.count() === 0), says([toggled, alone]));
    check('early-pause: ...the same in Firefox (the state says playing, and Jellyfin pauses the failed element): the retry comes paused', [inFirefox, aloneInFirefox].every(r => r.shows === 'Pause' && r.pressed === 1 && r.video.quiet && r.count() === 1), says([inFirefox, aloneInFirefox]));
    check('early-pause: ...off: the retry plays', !off.video.quiet && off.video.pauses === 0);
    const reloading = await earlyPauses(['early-pause']);
    await reloading.playing([reloading.film(1), reloading.film(2)]);
    reloading.pm.pause(reloading.video);
    await reloading.changes(reloading.video);
    await reloading.gone(() => reloading.pm.nextTrack());
    reloading.pm.playPause(reloading.video);
    await reloading.arrive();
    check('early-pause: Next as a paused video reloads, then its button (it shows Pause): the next video comes paused', reloading.pm.starts[1] === 'film2 paused' && reloading.count() === 1, reloading.pm.starts.join());
});
test('early-pause', async check => {
    // Rule 6: a film or song's quality changed. paused: it is paused then; during: what is pressed as the
    // new stream loads; again: changed a second time as it loads. came: paused or playing once it has loaded, how often
    // the script paused it, and the count.
    const changed = async (fixes, { paused, during, again, item = 'film', syncPlay } = {}) => {
        const r = await earlyPauses(fixes, { syncPlay }), played = r[item](1), player = r.playerFor(played);
        await r.playing([played]);
        if (paused) { r.pm.pause(player); await elementTurns(); }
        const pauses = player.pauses;
        await r.changes(player);
        if (during) { r.pm[during](player); await elementTurns(); }
        r.pressed = player.pauses - pauses;
        if (again) { await r.changes(player); }
        await r.load();
        r.came = `${player.quiet ? 'paused' : 'playing'} ${player.pauses - pauses - r.pressed} ${r.count()}`;
        return Object.assign(r, { player });
    };
    const fix = ['early-pause'], whilePaused = { paused: true }, PAUSED = 'paused 1 1', PLAYS = 'playing 0 0';
    const runs = await Promise.all([changed(fix, whilePaused), changed('f=', whilePaused), changed(fix, { paused: true, item: 'song' }), changed(fix, { paused: true, again: true }), changed(fix),
        changed(fix, { during: 'pause' }), changed(fix, { during: 'pause', again: true }), changed('f=', { during: 'pause', again: true }), changed(fix, { paused: true, during: 'unpause' }),
        changed(fix, { paused: true, syncPlay: true })]);
    const [film, off, song, twice, playing, pressed, pressedTwice, pressedOff, resumed, group] = runs.map(r => r.came);
    check('early-pause: a paused film\'s quality changed: the new stream comes paused, counted once', film === PAUSED, film);
    check('early-pause: ...off: it plays on (Jellyfin\'s bug)', off === PLAYS, off);
    check('early-pause: ...a song: the same', song === PAUSED, song);
    check('early-pause: ...changed again as the new stream loads: paused once, by the last one\'s play', twice === PAUSED, twice);
    check('early-pause: ...a film that plays: it plays on, nothing counted', playing === PLAYS, playing);
    check('early-pause: a Pause as the new stream loads: paused, by Jellyfin\'s own pause where the element holds it, else by the fix', /^paused/.test(pressed), pressed);
    check('early-pause: ...the quality changed once more: still paused; off, it plays', /^paused/.test(pressedTwice) && /^playing/.test(pressedOff), `${pressedTwice} | ${pressedOff}`);
    check('early-pause: a paused film\'s quality changed, Play pressed as the new stream loads: it plays', resumed === PLAYS, resumed);
    check('early-pause: a paused film changed in a SyncPlay group: left to SyncPlay', group === PLAYS, group);
    check('early-pause: ...Play pressed on the film that came paused: it plays', await (async () => { const r = runs[0]; r.pm.unpause(r.player); await elementTurns(); return !r.player.quiet; })());
});
test('early-pause', async check => {
    // Rule 6: only the user's pause is kept. failed: a film that plays, its new stream refused, which leaves the
    // element paused: Jellyfin's retry plays. pausedFailed: a paused one: the retry comes paused. picked: a paused film
    // changed, and another film picked as its new stream loads: that one plays.
    const run = async (pause, then) => {
        const r = await earlyPauses(['early-pause']);
        await r.playing([r.film(1), r.film(2)]);
        if (pause) { r.pm.pause(r.video); await elementTurns(); }
        await r.changes(r.video);
        await then(r);
        return r;
    };
    const retried = async r => { const back = r.retried(); await r.load('fail'); r.after = r.video.quiet; await back; await r.load(); };
    const [failed, pausedFailed, picked] = await Promise.all([run(false, retried), run(true, retried), run(true, async r => { await r.gone(() => r.pm.nextTrack()); await r.arrive(); })]);
    check('early-pause: a film that plays, its new stream refused (the element left paused): Jellyfin\'s retry plays, nothing counted', failed.after && !failed.video.quiet && failed.count() === 0, `${failed.after} ${failed.video.quiet} ${failed.count()}`);
    check('early-pause: ...a paused film: the retry comes paused', pausedFailed.video.quiet && pausedFailed.count() === 1, `${pausedFailed.video.quiet} ${pausedFailed.count()}`);
    check('early-pause: a paused film\'s quality changed, Next as its new stream loads: the next film plays', picked.pm.starts.join() === 'film1 playing,film2 playing' && !picked.video.quiet && picked.count() === 0, `${picked.pm.starts} ${picked.count()}`);
});
test('early-pause', async check => {
    // With stream-position, a text subtitle picked while a film opened at 1:00 first loads, and then its play refused,
    // which leaves the element paused: Jellyfin's retry plays.
    const r = await earlyPauses(['early-pause', 'stream-position']), film = r.film(1);
    r.pm.play({ items: [film], startPositionTicks: 600000000 });
    await r.fetch();
    r.pm.setSubtitleStreamIndex(-1, r.video);
    r.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, r.video);
    const back = r.retried();
    await r.load('fail');
    r.pm.getPlayerState(r.video);
    const after = r.video.quiet;
    await back; await r.load();
    check('early-pause: with stream-position, a film changed as it first loads, then refused: the retry plays, nothing counted', after && !r.video.quiet && r.count() === 0, `${after} ${r.video.quiet} ${r.count()}`);
});
test('early-pause', async check => {
    // A paused film played as a file, its quality changed twice: the first change's play, ended by the second's stream,
    // which jellyfin-web answers as a success (htmlMediaHelper.js v12.4 203-207), doesn't pause that one as it loads.
    const t = await streamChanges('f=early-pause', { start: 0 });
    t.pm.pause(t.player); await settle(); t.position();
    let pauses = 0;
    const pause = t.player.pause;
    t.player.pause = function () { pauses++; return pause.apply(this, arguments); };
    await bitrate(t); await t.reload(); await bitrate(t); await t.reload(); await settle();
    const loading = pauses;
    await t.plays(); await settle();
    check('early-pause: a paused film\'s quality changed twice: the second stream left to load, then paused, counted once', !loading && pauses === 1 && appliedCount(t.w, 'early-pause') === 1, `${loading} ${pauses} ${appliedCount(t.w, 'early-pause')} ${t.player.paused()}`);
});
test('early-pause', async check => {
    // A paused film's quality changed twice, the second stream Jellyfin's but not yet the element's (hls.js downloading):
    // the first one, loaded by then, is paused. And a film opened at 5:00 that the browser refused to start, changed.
    const t = await streamChanges('f=early-pause', { start: 0 });
    t.pm.pause(t.player); await settle(); t.position();
    await bitrate(t); await t.reload();
    const stream = t.player.streamInfo;
    t.player.streamInfo = Object.assign({}, stream); // the second one's
    await t.plays(); await settle();
    check('early-pause: a paused film\'s quality changed twice, the second stream still to reach the element: the first one paused', t.player.paused() && appliedCount(t.w, 'early-pause') === 1, `${t.player.paused()} ${appliedCount(t.w, 'early-pause')}`);
    // again: Stop and Resume instead of the change, the browser starting it this time.
    const refusing = async again => {
        const r = await streamChanges('f=early-pause', { start: 3000000000, loading: true }), own = Object.getOwnPropertyDescriptors(r.elem);
        r.player.streamInfo.started = true; r.elem.pause();
        Object.defineProperties(r.elem, { readyState: { configurable: true, get: () => 4 }, duration: { configurable: true, get: () => 600 }, currentTime: { configurable: true, get: () => 0, set() {} } });
        r.position();
        for (const name of ['readyState', 'duration', 'currentTime']) { delete r.elem[name]; if (own[name]) { Object.defineProperty(r.elem, name, own[name]); } }
        if (again) {
            const before = r.pm.streamInfos.length;
            r.pm.play({ items: [r.pm.currentItem(r.player)], startPositionTicks: 3000000000 });
            await until(() => r.pm.streamInfos.length > before, 30000); await settle();
        } else {
            await r.change(() => r.pm.setAudioStreamIndex(2, r.player)); await r.reload();
        }
        await r.plays(); await settle();
        return `${r.player.paused() ? 'paused' : 'playing'} ${appliedCount(r.w, 'early-pause')}`;
    };
    const [refused, resumed] = await Promise.all([refusing(false), refusing(true)]);
    check('early-pause: a film opened at 5:00 that the browser refused to start, its sound changed: paused still, counted', refused === 'paused 1', refused);
    check('early-pause: ...picked again instead: it plays', resumed === 'playing 0', resumed);
});
test('early-pause', async check => {
    // Another plugin's wrappers of the three commands (marked, as DogEar's are), put on before the fix's or after:
    // each runs, the marks stay on top, the command goes on to Jellyfin with its answer, and the Pause counts.
    const wrapped = async how => {
        const r = await earlyPauses(['early-pause'], { wrapped: how });
        r.pm.play({ items: [r.song(1)] });
        r.answer = r.pm.pause();
        await r.arrive();
        return r;
    };
    const runs = await Promise.all([wrapped('before'), wrapped('after')]);
    check('early-pause: another plugin\'s wrappers of pause, unpause and playPause, before the fix\'s or after: both run, its marks on top, Jellyfin\'s answer kept, the song comes paused',
        runs.every(r => r.sent.join() === 'pause' && r.answer === 'paused' && EARLY_COMMANDS.every(n => r.pm[n].__otherPause === true) && r.pm.starts.join() === 'song1 paused' && r.count() === 1),
        runs.map(r => r.sent.join() + ' ' + r.pm.starts.join()).join(' | '));
    check('early-pause: ...each wrapped once by the script', runs.every(r => EARLY_COMMANDS.every(n => (r.pm[n].__wcfWraps || 1) === 1)));
});

test('early-pause', async check => {
    // Beside next-stop, which answers the same plays: a Pause, then a Stop, between a song's end and the next song.
    // The Stop is carried out as with next-stop alone, the next song's play never started, so nothing is paused.
    const runs = await Promise.all(['f=next-stop,early-pause', 'f=next-stop'].map(f => nextStops(f, 'audio')));
    for (const t of runs) {
        // the Pause passed on reaches the player still current, which holds nothing
        const pause = t.audio.pause;
        t.pauseSent = 0;
        t.audio.pause = function () { t.pauseSent++; return pause.apply(this, arguments); };
        await t.ends(); t.pm.pause(); await t.stop(); await t.user();
    }
    const [both, alone] = runs;
    check('early-pause: with next-stop on, a Pause then a Stop between two songs: stopped as with next-stop alone, nothing paused or failed', both.stopped() && alone.stopped() && both.pauseSent === 1 &&
        appliedCount(both.w, 'next-stop') === appliedCount(alone.w, 'next-stop') && !appliedCount(both.w, 'early-pause') && !both.w.__webClientFixes.failed.length, nextStopDetail(both) + ' ' + both.w.__webClientFixes.failed.join());
});
