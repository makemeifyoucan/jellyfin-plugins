// ================================================================ skipped-load (not reported)
'use strict';
const {
    appliedCount, checksOf, filmItem, followed, heldBeforeAsked, introFilm, introTwice, jellyfinPlayback, letOn, liveChannels, newQuality, sheetHeld, shiftClock, songItem, test, THEME_PLAY, turns, unanswered, until, viewEvent, wait
} = require('../shared');

// jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) in a browser where hls.js may play a stream: the
// audio player's HEAD request goes through the page's fetch. held.head: such a request waits for head(); held.file:
// an element's file waits for file(id). pick(item): playbackManager.play, as far as the player's play, or, with
// held.info, the server's PlaybackInfo (info(): the oldest let go). sounding(): the items heard, in the page or out
// of it. now(): what playbackManager has playing. opts.live: what the video player (or the one it names) is handed is a
// channel's stream (liveChannels: ends()).
async function skips(fixes, opts = {}) {
    const heads = [], held = { head: false, file: false, info: false }, seen = [], ratios = [];
    let t = null;
    t = await jellyfinPlayback(fixes, Object.assign({
        hls: true,
        before: win => {
            const fetch = win.fetch;
            win.fetch = function (url, init) {
                if (!init || init.method !== 'HEAD') { return fetch.apply(this, arguments); }
                const answer = { ok: true, status: 200, headers: { get: () => 'audio/mpeg' } };
                return held.head ? new Promise((resolve, reject) => heads.push(error => (error ? reject(error) : resolve(answer)))) : Promise.resolve(answer);
            };
        },
        head: url => t.w.fetch(url, { method: 'HEAD' }).then(r => r.headers.get('Content-Type')),
        registered: true
    }, opts, {
        players: p => {
            const list = opts.players ? opts.players(p) : [p.audio, p.video];
            list.forEach(player => {
                const play = player.play;
                player.play = function (s) { // under the fix's wrapper, put there as the player is registered
                    seen.push((s.item || s.items[0]).Id);
                    ratios.push(String(s.aspectRatio));
                    return play.apply(this, arguments);
                };
            });
            return list;
        }
    }));
    const channels = opts.live ? liveChannels(t, [t[opts.live === true ? 'video' : opts.live]], { shared: opts.shared }) : null; // over the fix's wrapper
    if (opts.app) { t.hand(); await followed(); }
    const itemOf = el => (/\/(song\w*|film\w*|theme\w*)\//.exec(el.getAttribute('src') || '') || [])[1];
    const file = async id => { const el = t.loading().find(e => itemOf(e) === id); if (el) { t.media.metadata(el, 180); } await followed(); };
    const pick = async (item, more) => {
        t.media.defaultDuration = held.file ? undefined : 180;
        const n = seen.length, waits = t.pm.held('playbackInfo');
        if (held.info) { t.pm.hold('playbackInfo'); } else { t.pm.unhold('playbackInfo'); }
        t.pm.play(Object.assign({ items: [Object.assign({}, item)], fullscreen: true }, more)).catch(() => {});
        await until(() => (held.info ? t.pm.held('playbackInfo') > waits : seen.length > n), 9000);
        await followed();
    };
    // A play asked for that never comes to anything (theme media, something of the user's under way).
    const ask = async (item, more) => { t.pm.play(Object.assign({ items: [Object.assign({}, item)], fullscreen: true }, more)).catch(() => {}); await followed(); await wait(300); };
    // pick, held at what (head, file or info) as it is made.
    const pickHeld = async (what, item, more) => { held[what] = true; await pick(item, more); held[what] = false; };
    return Object.assign(t, {
        heldBack: held, ask, pick, pickHeld, file, ends: () => (channels ? channels.ends() : ''),
        head: async error => { const answer = heads.shift(); if (answer) { answer(error); } await followed(); await wait(50); },
        info: async () => { t.pm.release('playbackInfo'); await followed(); await wait(50); },
        sounding: () => t.elements().filter(el => el.getAttribute('src') && !el.paused && el.readyState > 0).map(itemOf).join(),
        now: () => { const p = t.pm.getCurrentPlayer(); return p && p.streamInfo ? p.streamInfo.item.Id : null; },
        handed: () => seen.length, ratios: () => ratios.join(),
        counted: () => appliedCount(t.w, 'skipped-load'), failed: () => t.w.__webClientFixes.failed.join(),
        detail: () => `sounding ${t.sounding()} now ${t.now()} current ${t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id} starts ${t.startedItems()} stopped ${t.stoppedItems()} handed ${seen} ends ${channels ? channels.ends() : ''} counted ${t.counted()} failed ${t.failed()}`
    });
}
// hls.js, which loads as a page first needs it, held back: run each of the list for it to come.
const holdHls = t => {
    const waiting = [], later = t.w.setTimeout;
    t.w.setTimeout = function (fn) { if (/new Hls\(/.test(String(fn))) { waiting.push(fn); return 0; } return later.apply(this, arguments); };
    return waiting;
};
const BOOKS = { players: p => [Object.assign(p.another('dogearplayer'), { canPlayItem: item => /book/.test(item.Id) }), p.audio, p.video] }; // another plugin's player for books
const book = songItem('songbook1'), MARK = { aspectRatio: 'dogear-1-1' }; // its mark, as DogEar's
// skips, with that player, its audio element its own (as DogEar's).
async function besideBooks(fixes, opts) {
    const t = await skips(fixes, Object.assign({}, BOOKS, opts));
    const el = t.w.document.createElement('audio');
    t.pm.getPlayers().find(p => p.id === 'dogearplayer')._mediaElement = t.w.document.body.appendChild(el);
    return t;
}
// A book picked there, loading its file; then started, its file come.
const bookLoads = async t => { await t.pickHeld('file', book, MARK); await until(() => t.loading().length, 9000); };
const bookStarts = async t => { await t.file('songbook1'); await until(() => t.now() === 'songbook1', 9000); await followed(); };
const FILMS_CONVERTED = { DirectPlayProfiles: [{ Type: 'Audio', Container: 'mp3', AudioCodec: 'mp3' }], TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming' }] };
// A new quality, then a seek, as a remote control's too: each has the current player load what it has again.
const reloads = async t => {
    newQuality(t); await wait(500);
    t.pm.seek(600000000); await wait(500);
};
const [song1, song2, song3, film1, film2] = [songItem('song1'), songItem('song2'), songItem('song3'), filmItem('film1'), filmItem('film2')];
const station = Object.assign({}, film1, { Type: 'TvChannel' }); // a Live TV channel
const APP = { app: true, players: p => [p.exo, p.audio, p.video] };
const EVERY = 'f=skipped-load,next-stop,next-twice,early-pause,early-tracks,loading-place,stream-stop,stream-early,stale-player,nowplaying-stop';
const THEMES = [songItem('theme1'), Object.assign({}, THEME_PLAY, { items: [songItem('theme1'), songItem('theme2')] })];
// A Live TV channel loading its file, over what plays (over: an item, if any).
async function channelLoads(fixes, over, opts) {
    const t = await skips(fixes, Object.assign({ live: true }, opts));
    if (over) { await t.pick(over); await until(() => t.now() === over.Id, 9000); await followed(); }
    await t.pickHeld('file', station); await until(() => t.loading().length, 9000);
    return t;
}
// song1 plays, then song2, held as asked (head or file).
const overSong = async (t, what) => { await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed(); await t.pickHeld(what, song2); };
test('skipped-load', async check => {
    // A song's HEAD request held, another song or a film picked, then the answer.
    const run = async (fixes, item) => { const t = await skips(fixes); await overSong(t, 'head'); await t.pick(item); await until(() => t.now() === item.Id, 9000); await t.head(); return t; };
    const [song, film, all, songOff, filmOff] = await Promise.all([run('f=skipped-load', song3), run('f=skipped-load', film1), run('f=skipped-load,next-stop,next-twice,early-pause,loading-place,stream-stop,stream-early', film1), run('f=', song3), run('f=', film1)]);
    check('skipped-load: a song skipped before its HEAD request is answered: the song picked after it plays on, nothing else started, counted once', song.sounding() === 'song3' && song.now() === 'song3' && song.startedItems() === 'song1,song3' && song.counted() === 1 && !song.failed(), song.detail());
    check('skipped-load: ...a film picked after it plays alone', film.sounding() === 'film1' && film.now() === 'film1' && film.startedItems() === 'song1,film1' && film.counted() === 1 && !film.failed(), film.detail());
    check('skipped-load: ...the same beside the other fixes of a loading item, none of them stepping in', all.sounding() === 'film1' && all.now() === 'film1' && all.startedItems() === 'song1,film1' && all.counted() === 1 && !appliedCount(all.w, 'next-stop') && !all.failed(), all.detail());
    check('skipped-load: off: the song skipped replaces the other, or plays over the film (the bug)', songOff.sounding() === 'song2' && songOff.now() === 'song2' && filmOff.sounding().split(',').sort().join() === 'film1,song2' && filmOff.now() === 'song2', songOff.detail() + ' | ' + filmOff.detail());
});
test('skipped-load', async check => {
    // With nothing playing: a song, then a film, and the other way round; the first held at its HEAD or its file.
    const run = async (fixes, first, second, what) => {
        const t = await skips(fixes);
        await t.pickHeld(what, first);
        await t.pick(second); await until(() => t.now() === second.Id, 9000);
        if (what === 'head') { await t.head(); } else { await t.file(first.Id); }
        t.before = t.detail(); t.heard = t.sounding(); t.playing = t.now();
        t.dropped = first.MediaType === second.MediaType || !(first.MediaType === 'Audio' ? t.audio : t.video).streamInfo; // its player's stream let go, as at a stop of Jellyfin's
        await t.pm.stop(); await wait(1500);
        return t;
    };
    const cases = [[song2, film1, 'head'], [song2, film1, 'file'], [film1, song2, 'file'], [song2, song3, 'head'], [film1, film2, 'file']];
    const on = await Promise.all(cases.map(c => run('f=skipped-load', ...c))), off = await Promise.all(cases.slice(0, 3).map(c => run('f=', ...c)));
    on.forEach((t, i) => {
        const [first, second, what] = cases[i];
        check(`skipped-load: nothing playing, ${first.Id} held at its ${what}, ${second.Id} picked: it alone plays, and a Stop ends it`, t.heard === second.Id && t.playing === second.Id && t.startedItems() === second.Id && t.counted() === 1 && t.dropped && !t.sounding() && !t.pm.getCurrentPlayer() && !t.failed(), t.before + ' | after the Stop ' + t.detail());
    });
    check('skipped-load: off: both play, and after a Stop one still does (the bug)', off.every(t => t.heard.split(',').length === 2 && t.sounding().split(',').filter(Boolean).length === 1), off.map(t => t.before + ' -> ' + t.sounding()).join(' | '));
});
test('skipped-load', async check => {
    // The Android app: a song's file held, a film picked, which the app's own player takes; then another song.
    // slow: the app's player given the film only that long after Jellyfin stopped the song.
    const run = async (fixes, slow = 0) => {
        const t = await skips(fixes, APP);
        await overSong(t, 'file'); t.heldBack.info = !!slow; await t.pick(film1);
        if (slow) { await wait(slow); await t.info(); t.heldBack.info = false; }
        await wait(1500);
        t.during = `${t.now()} ${t.startedItems()} ${t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id}`;
        await t.pick(song3); await until(() => t.now() === 'song3', 9000);
        return t;
    };
    const [on, off, alone, slow] = await Promise.all([run('f=skipped-load,stale-player,next-stop'), run('f=stale-player,next-stop'), run('f=skipped-load'), run('f=skipped-load,stale-player', 1500)]);
    check('skipped-load: Android app: a song still loading as a film goes to the app\'s player isn\'t shown as playing', on.exo.played.join() === 'film1' && on.during === 'null song1 null' && on.counted() === 1 && !on.failed(), on.during + ' | ' + on.detail());
    check('skipped-load: ...and the next song picked plays', on.sounding() === 'song3' && on.startedItems() === 'song1,song3', on.detail());
    check('skipped-load: ...the film reaching the app\'s player well after the song was stopped: the same', slow.during === on.during && slow.counted() === 1 && !slow.failed(), slow.during);
    check('skipped-load: ...without stale-player, the audio player left current: the skipped song not started, and the next one picked plays', alone.during === 'song2 song1 htmlaudioplayer' && alone.sounding() === 'song3' && alone.counted() === 1 && !alone.failed(), alone.during + ' | ' + alone.detail());
    check('skipped-load: off: the song is started and current during the film (the bug)', off.during === 'song2 song1,song2 htmlaudioplayer', off.during);
});
test('skipped-load', async check => {
    // A converted song, its HEAD request answered: it waits for hls.js instead, on its way when next is picked.
    // Nothing holds that wait back: hls.js comes once next plays (gap: before it reaches its player).
    const run = async (fixes, next, gap) => {
        const t = await skips(fixes, { head: url => Promise.resolve(/song2/.test(url) ? 'application/x-mpegurl' : 'audio/mpeg') });
        const waiting = holdHls(t);
        const hls = async () => { t.waited = waiting.length; waiting.forEach(fn => fn()); await wait(500); };
        await overSong(t, 'head');
        if (gap) { await t.pickHeld('info', next); await wait(1500); await hls(); await t.info(); } else { await t.pick(next); }
        await until(() => t.now() === next.Id, 9000); await followed();
        if (!gap) { await hls(); }
        t.before = t.detail(); t.heard = t.sounding(); t.shown = t.now();
        await t.pm.stop(); await wait(1500);
        return t;
    };
    const [on, off, early, song] = await Promise.all([run('f=skipped-load', film1), run('f=', film1), run('f=skipped-load', film1, true), run('f=skipped-load', song3)]);
    // The song's hls.js come once the next song too was skipped, whose stream holds the player's place: the song plays, is
    // the one shown, and a new quality loads.
    const late = await skips('f=skipped-load', { head: url => (/song2/.test(url) ? Promise.resolve('application/x-mpegurl') : late.w.fetch(url, { method: 'HEAD' }).then(() => 'audio/mpeg')) });
    const waiting = holdHls(late);
    await overSong(late, 'head'); await late.pickHeld('head', song3); await late.pickHeld('info', film1); await late.head();
    const place = late.now(), came = waiting.length; waiting.forEach(fn => fn()); await until(() => late.sounding() === 'song2', 9000); await wait(500);
    const n = late.handed(); newQuality(late); await wait(1000);
    check('skipped-load: a song that starts late in a player whose place was held: a new quality loads', came === 1 && place === 'song3' && late.now() === 'song2' && late.handed() === n + 1 && !late.failed(), `${came} ${place} ${n} ${late.handed()} ${late.detail()}`);
    // ...and a theme song kept from playing leaves it the one shown.
    const theme = await skips('f=skipped-load', { head: url => Promise.resolve(/song2/.test(url) ? 'application/x-mpegurl' : 'audio/mpeg') });
    const hlsLate = holdHls(theme);
    await theme.pickHeld('info', ...THEMES); await theme.pick(song2); await theme.pick(song3); await until(() => theme.now() === 'song3', 9000); await followed();
    hlsLate.forEach(fn => fn()); await until(() => theme.sounding() === 'song2', 9000); await wait(500); const shown = theme.now(); await theme.info(); await wait(500);
    check('skipped-load: ...and a theme song kept from playing then changes nothing', hlsLate.length === 1 && theme.sounding() === 'song2' && shown === 'song2' && theme.now() === 'song2' && !theme.failed(), `${hlsLate.length} ${shown} ${theme.detail()}`);
    // ...one asked for before it started, for the song whose stream held the place, doesn't.
    const old = await skips('f=skipped-load', { head: url => (/song2/.test(url) ? Promise.resolve('application/x-mpegurl') : old.w.fetch(url, { method: 'HEAD' }).then(() => 'audio/mpeg')) });
    const hlsWaits = holdHls(old);
    await overSong(old, 'head'); await old.pickHeld('head', song3); await old.pickHeld('info', film1); await old.head();
    old.pm.hold('changeInfo'); newQuality(old); await wait(500); const asked = old.pm.held('changeInfo');
    hlsWaits.forEach(fn => fn()); await until(() => old.sounding() === 'song2', 9000); await wait(500);
    old.pm.release('changeInfo'); await wait(500); const plays = old.sounding() === 'song2' && old.now() === 'song2'; await old.info(); await until(() => old.now() === 'film1', 9000); await followed();
    check('skipped-load: ...one asked for before that start, for the song that held the place, is not played', asked === 1 && plays && !/song3/.test(old.sounding() + old.startedItems()) && !old.failed(), `${asked} ${plays} ${old.detail()}`);
    const alone = t => t.waited === 1 && t.heard === 'film1' && !t.sounding() && !t.pm.getCurrentPlayer() && t.counted() === 1 && !t.audio._hlsPlayer && !t.failed();
    check('skipped-load: a converted song skipped while hls.js is on its way: the film alone sounds, and a Stop ends it', alone(on), on.before + ' | after the Stop ' + on.detail());
    check('skipped-load: ...hls.js come before the film reaches its player: the same', alone(early), early.before + ' | after the Stop ' + early.detail());
    check('skipped-load: off: both sound (the bug)', off.heard.split(',').length === 2, off.before);
    check('skipped-load: ...another song picked: the one skipped takes its element, as Jellyfin has it, and is the one shown', song.waited === 1 && song.heard === 'song2' && song.shown === 'song2' && !song.sounding() && !song.failed(), song.before);
});
test('skipped-load', async check => {
    // The same song picked twice, the first press's HEAD request held: the second's is its own.
    const again = await skips('f=skipped-load');
    await overSong(again, 'head'); await again.pick(song2); await until(() => again.now() === 'song2', 9000); await again.head();
    check('skipped-load: a song picked again while its HEAD request is held plays', again.sounding() === 'song2' && again.startedItems() === 'song1,song2' && !again.failed(), again.detail());
    // A Stop as a film loads over another is next-stop's: with that fix off, Jellyfin has the film stopped shown.
    const stop = await skips('f=skipped-load');
    await stop.pick(film1); await until(() => stop.now() === 'film1', 9000); await followed();
    await stop.pickHeld('file', film2); await stop.pm.stop(); await wait(500);
    check('skipped-load: a Stop as a film loads is left to next-stop', !stop.counted() && stop.startedItems() === 'film1,film2', stop.detail());
    // A third pick right after the second reaches its player, before that one starts, the first song's file held.
    const third = async fixes => {
        const t = await skips(fixes);
        await overSong(t, 'file'); await t.pickHeld('file', film1);
        await t.pick(song3); await until(() => t.now() === 'song3', 9000); await followed();
        return t;
    };
    const [on, off] = await Promise.all([third('f=skipped-load'), third('f=')]);
    check('skipped-load: a third pick while the second\'s file loads plays, as without the fix', on.sounding() === 'song3' && on.now() === 'song3' && off.now() === 'song3' && !on.failed(), on.detail() + ' | off ' + off.detail());
});
test('skipped-load', async check => {
    // A photo or a book opened while a song loads: Jellyfin plays the song beside it (playOther, 2343).
    const photoPlayer = () => ({ name: 'Photo Player', type: 'mediaplayer', id: 'photoplayer', isLocalPlayer: true, shown: 0, play() { this.shown++; return Promise.resolve(); }, stop: () => Promise.resolve(), canPlayMediaType: type => type === 'Photo' });
    const photo = photoPlayer();
    const t = await skips('f=skipped-load', { players: p => [p.audio, p.video, photo] });
    await t.pickHeld('file', song2);
    photo.play({ items: [{ Id: 'photo1', MediaType: 'Photo' }], startIndex: 0 }); await followed();
    await t.file('song2'); await until(() => t.now() === 'song2', 9000); await followed();
    check('skipped-load: a photo opened while a song loads: the song plays', photo.shown === 1 && t.sounding() === 'song2' && t.startedItems() === 'song2' && !t.counted() && !t.failed(), t.detail());
    // ...and over a page's theme songs: the next of them plays, and so does one still on its way, or its file.
    const open = p => p.pm.play({ items: [{ Id: 'photo1', MediaType: 'Photo', ServerId: 'srv1' }] }).catch(() => {});
    const withPhotos = () => { const p = photoPlayer(); return skips('f=skipped-load', { players: l => [l.audio, l.video, p] }); };
    const [queue, info, file] = await Promise.all([withPhotos(), withPhotos(), withPhotos()]);
    await queue.pick(...THEMES); await until(() => queue.now() === 'theme1', 9000); await followed(); await open(queue); await followed();
    queue.media.finish(queue.audio._mediaElement); await until(() => queue.now() === 'theme2' && queue.sounding(), 9000); await followed();
    await info.pickHeld('info', ...THEMES); await open(info); await followed(); await info.info(); await until(() => info.now() === 'theme1', 9000); await followed();
    await file.pickHeld('file', ...THEMES); await open(file); await followed(); await file.file('theme1'); await until(() => file.now() === 'theme1', 9000); await followed();
    check('skipped-load: a photo opened leaves a page its theme songs', queue.sounding() === 'theme2' && info.sounding() === 'theme1' && file.sounding() === 'theme1' && [queue, info, file].every(p => !p.counted() && !p.failed()), [queue, info, file].map(p => p.detail()).join(' | '));
    // Opened as a film loads: that film is still under way, and the next page's theme song isn't passed on.
    const film = await withPhotos();
    await film.pick(film2); await until(() => film.now() === 'film2', 9000); await followed();
    await film.pickHeld('file', film1); await open(film); await film.ask(...THEMES); await film.file('film1'); await until(() => film.now() === 'film1' && film.sounding(), 9000); await followed();
    check('skipped-load: a photo opened as a film loads: a theme song still leaves that film alone', film.sounding() === 'film1' && film.now() === 'film1' && !film.failed(), film.detail());
});
test('skipped-load', async check => {
    // Theme media isn't the user's pick: it drops nothing of theirs, and theirs drops it.
    const under = await skips('f=skipped-load');
    await under.pickHeld('file', film1);
    await under.ask(songItem('theme1'), THEME_PLAY); await under.file('film1'); await until(() => under.now() === 'film1', 9000);
    check('skipped-load: a theme song played as a film loads drops nothing: the film plays, alone', under.now() === 'film1' && under.sounding() === 'film1' && under.startedItems() === 'film1' && under.counted() === 1 && !under.failed(), under.detail());
    // ...nor of a song over another, whose player playbackManager would stop for the theme.
    const song = await skips('f=skipped-load');
    await overSong(song, 'head'); await song.ask(songItem('theme1'), THEME_PLAY);
    await song.head(); await until(() => song.now() === 'song2', 9000); await followed();
    check('skipped-load: a theme song played as a song loads over another: that song alone plays once it is there', song.sounding() === 'song2' && song.now() === 'song2' && song.startedItems() === 'song1,song2' && song.counted() === 1 && !song.failed(), song.detail());
    const over = await skips('f=skipped-load');
    await over.pickHeld('head', songItem('theme1'), THEME_PLAY);
    await over.pick(film1); await until(() => over.now() === 'film1', 9000); await over.head();
    check('skipped-load: a theme song still loading as a film is picked is dropped', over.sounding() === 'film1' && over.now() === 'film1' && over.counted() === 1, over.detail());
});
test('skipped-load', async check => {
    // A film and its page's theme songs (two, as a series can have) asked for over nothing, both as far as the server's
    // PlaybackInfo, either way round: the theme never starts, whichever of Jellyfin's or another's player has the film.
    const run = async (fixes, first, second, opts) => {
        const t = await skips(fixes, opts);
        await t.pickHeld('info', ...first);
        const refused = second === THEMES && fixes !== 'f='; // not passed on, the film under way
        if (refused) { await t.ask(...second); } else { await t.pickHeld('info', ...second); }
        await t.info(); await until(() => t.now(), 2000); await followed();
        if (!refused) { await t.info(); await until(() => t.now() === second[0].Id, 2000); }
        await wait(1500);
        t.queue = t.pm.playlist.map(i => i.Id).join();
        t.heard = t.sounding(); t.shown = t.now(); t.before = `${t.detail()} queue ${t.queue}`;
        await t.pm.stop(); await wait(1500);
        t.said = `${t.before} | after a Stop ${t.detail()}`;
        return t;
    };
    const stopped = t => !t.sounding() && !t.pm.getCurrentPlayer() && t.counted() === 1 && !t.failed();
    const alone = (t, id) => t.heard === id && t.shown === id && t.queue === id && t.startedItems() === id && stopped(t);
    const [on, all, off] = await Promise.all(['f=skipped-load', EVERY, 'f='].map(f => run(f, THEMES, [film1])));
    check('skipped-load: a theme song asked for before a film never starts: the film plays alone, its queue kept, and a Stop ends it', alone(on, 'film1'), on.said);
    check('skipped-load: ...the same beside the other fixes of a loading item, none of them stepping in', alone(all, 'film1') && ['next-stop', 'stale-player', 'loading-place'].every(f => !appliedCount(all.w, f)), all.said);
    check('skipped-load: off: both sound, and a Stop ends the film alone (the bug)', off.heard.split(',').sort().join() === 'film1,theme1' && off.sounding() === 'theme1', off.said);
    const [song, film, video] = await Promise.all([run('f=skipped-load', [film1], [song1]), run('f=skipped-load', [song1], [film1]), run('f=skipped-load', THEMES, [filmItem('themevideo'), THEME_PLAY])]);
    check('skipped-load: a film and then a song picked over nothing, the film\'s stream the first to come: the song alone plays, and a Stop ends it', alone(song, 'song1'), song.said);
    check('skipped-load: ...and a song, then a film: the film alone', alone(film, 'film1'), film.said);
    check('skipped-load: a theme song asked for before another page\'s theme video never starts', alone(video, 'themevideo'), video.said);
    const [late, lateOff] = await Promise.all(['f=skipped-load', 'f='].map(f => run(f, [film1], THEMES)));
    check('skipped-load: a theme song asked for as a film is on its way never starts: a Stop is for the film', alone(late, 'film1'), late.said);
    check('skipped-load: off: the song sounds over the film, and a Stop ends the song alone (the bug)', lateOff.shown === 'theme1' && lateOff.sounding() === 'film1', lateOff.said);
    // The next page's theme songs play after either, one after the other.
    for (const t of [on, late]) { await t.pick(...THEMES); await until(() => t.now() === 'theme1', 9000); await followed(); }
    const plays = [on, late].map(t => t.sounding()).join();
    on.media.finish(on.audio._mediaElement); await until(() => on.now() === 'theme2', 9000); await followed();
    check('skipped-load: ...and once the film is stopped, a page\'s theme songs play', plays === 'theme1,theme1' && on.sounding() === 'theme2', `${plays} | ${on.detail()} | ${late.detail()}`);
    // Another plugin's player, and a film in the Android app's own player, which never becomes current.
    const [other, exo, exoLate] = await Promise.all([run('f=skipped-load', THEMES, [film1], { players: p => [p.another('otherplayer', 'video'), p.audio, p.video] }), run('f=skipped-load', THEMES, [film1], APP), run('f=skipped-load', [film1], THEMES, APP)]);
    check('skipped-load: a film in another plugin\'s player: the same', alone(other, 'film1'), other.said);
    check('skipped-load: Android app: a film in the app\'s player: the same, either way round', [exo, exoLate].every(t => t.exo.played.join() === 'film1' && !t.heard && t.shown === null && !t.startedItems() && stopped(t)), exo.said + ' || ' + exoLate.said);
});
test('skipped-load', async check => {
    // A theme song already in its player, its file on the way, as a film is picked: it never starts.
    const loading = await skips('f=skipped-load');
    await loading.pickHeld('file', ...THEMES); await loading.pickHeld('info', film1);
    await loading.file('theme1'); await wait(500); const silent = !loading.sounding() && !loading.now();
    await loading.info(); await until(() => loading.now() === 'film1', 9000); await followed();
    check('skipped-load: a theme song whose file comes once a film is picked never starts', silent && loading.sounding() === 'film1' && loading.startedItems() === 'film1' && loading.counted() === 1 && !loading.failed(), `${silent} ${loading.detail()}`);
    // A film that still loads as the theme song comes: a channel, one loading again, one that never does.
    const during = async (opts, meanwhile) => {
        const t = await skips('f=skipped-load', opts);
        await t.pickHeld('info', ...THEMES); await meanwhile(t);
        await t.info(); await wait(500); t.quiet = !/theme/.test(t.sounding());
        return t;
    };
    const channel = await during({ live: true }, t => t.pickHeld('file', film1));
    await channel.file('film1'); await until(() => channel.now() === 'film1', 9000);
    check('skipped-load: a theme song coming as a channel loads never starts', channel.quiet && channel.sounding() === 'film1' && channel.startedItems() === 'film1' && !channel.ends() && !channel.failed(), channel.detail());
    const again = await during({}, async t => {
        await t.pick(film1); await until(() => t.now() === 'film1', 9000); await followed();
        t.media.defaultDuration = undefined; newQuality(t); await wait(500);
    });
    const reloading = again.loading().length; await again.file('film1'); await until(() => again.sounding(), 9000);
    check('skipped-load: ...nor as a film loads again for a new quality', again.quiet && reloading === 1 && again.sounding() === 'film1' && again.now() === 'film1' && !again.failed(), `${reloading} ${again.detail()}`);
    const stuck = await during({}, async t => { await t.pickHeld('file', film1); await t.pm.stop(); });
    await stuck.ask(songItem('theme3'), THEME_PLAY); const kept = !stuck.sounding();
    shiftClock(stuck.w, () => 16000);
    await stuck.pick(songItem('theme3'), THEME_PLAY); await until(() => stuck.now() === 'theme3', 9000); await followed();
    check('skipped-load: a film that never loads keeps the pages\' theme songs silent for 15 s, no longer', stuck.quiet && kept && stuck.sounding() === 'theme3' && !stuck.failed(), `${kept} ${stuck.detail()}`);
});
test('skipped-load', async check => {
    // A theme song kept from playing in the audio player, the current one, which has a song of the user's: that song
    // stays the player's, playing or still loading.
    const beside = async (more, fixes, opts) => {
        const t = await skips(fixes || 'f=skipped-load', opts);
        await t.pickHeld('info', ...THEMES); await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed();
        await more(t); return t;
    };
    const playing = await beside(async t => { await t.info(); await wait(500); });
    check('skipped-load: a theme song kept from playing where a song plays: that song is still the one shown', playing.sounding() === 'song1' && playing.now() === 'song1' && playing.counted() === 1 && !playing.failed(), playing.detail());
    await playing.pm.stop(); await wait(1500);
    check('skipped-load: ...and a Stop ends it', !playing.sounding() && playing.stoppedItems() === 'song1', playing.detail());
    // Beside the other fixes, and in Jellyfin Desktop's player: a new quality of that song loads, its Stop is told.
    const quality = async t => { await t.info(); await wait(500); const n = t.handed(); newQuality(t); await wait(1000); t.again = t.handed() - n; t.shown = t.now(); await t.pm.stop(); await wait(1500); };
    const [others, desktop] = await Promise.all([beside(quality, EVERY), beside(quality, EVERY, { players: p => [p.another('mpvaudioplayer'), p.video] })]);
    check('skipped-load: ...and a new quality of it loads', [others, desktop].every(t => t.again === 1 && t.shown === 'song1' && t.stoppedItems() === 'song1' && !/theme/.test(t.startedItems()) && !t.failed()), others.detail() + ' | ' + desktop.detail());
    // The next song, late, starts once a theme song was asked for and before that reaches the player: still the one shown.
    const slow = await skips(EVERY);
    await slow.pick(song1, { items: [song1, song2] }); await until(() => slow.now() === 'song1', 9000); await followed();
    slow.heldBack.head = true; slow.pm.nextTrack(); await until(() => slow.handed() === 2, 9000); await followed(); slow.heldBack.head = false;
    await slow.pickHeld('info', ...THEMES); await slow.head(); await until(() => slow.now() === 'song2', 9000); await followed();
    await slow.info(); await wait(500);
    check('skipped-load: ...where a song has started since a theme song was asked for: the same', slow.sounding() === 'song2' && slow.now() === 'song2' && !slow.failed(), slow.detail());
    // A theme video over a film: the film keeps its subtitles.
    const tracks = await skips(EVERY);
    await tracks.pickHeld('info', filmItem('themevideo'), THEME_PLAY); await tracks.pick(film1); await until(() => tracks.now() === 'film1', 9000); await followed();
    tracks.video.subtitleStreamIndex = 3; await tracks.info(); await wait(500);
    check('skipped-load: a theme video kept from playing over a film leaves it its subtitles', tracks.video.subtitleStreamIndex === 3 && tracks.now() === 'film1' && tracks.sounding() === 'film1' && !tracks.failed(), `${tracks.video.subtitleStreamIndex} ${tracks.detail()}`);
    const next = await beside(async t => { await t.pickHeld('file', song2); await t.info(); await wait(500); t.shown = t.now(); await t.file('song2'); await until(() => t.sounding(), 9000); await followed(); });
    check('skipped-load: ...where a song loads: the same', next.shown === 'song2' && next.now() === 'song2' && next.sounding() === 'song2' && next.startedItems() === 'song1,song2' && !next.failed(), `${next.shown} ${next.detail()}`);
    // ...or nothing, the song after it being fetched: the next pick isn't lost, the theme song not heard at a new
    // quality or a seek before it.
    const loses = async t => {
        await t.pickHeld('info', song2); await t.info(); await wait(500); await reloads(t);
        t.quiet = !t.sounding() && t.startedItems() === 'song1' && t.pm.getCurrentPlayer() === t.audio && !t.audio.isChangingStream; t.before = t.detail();
        t.pm.unhold('playbackInfo'); await t.pick(film2); await until(() => t.now() === 'film2', 9000); await followed();
    };
    const helds = await Promise.all(['f=skipped-load', EVERY].map(f => beside(loses, f)));
    check('skipped-load: ...where nothing does: a film picked then plays, the theme song not heard at a new quality or a seek before it', helds.every(t => t.quiet && t.now() === 'film2' && !/theme/.test(t.sounding() + t.startedItems()) && !t.failed()), helds.map(t => `${t.quiet} ${t.before} | ${t.detail()}`).join(' || '));
});
test('skipped-load', async check => {
    // A film still loading over another, the page left for one with a theme song: Jellyfin would stop it for the song.
    const page = await skips('f=skipped-load');
    await page.pick(film2); await until(() => page.now() === 'film2', 9000); await followed();
    await page.pickHeld('file', film1); await page.ask(...THEMES); await page.file('film1'); await until(() => page.now() === 'film1' && page.sounding(), 9000); await followed();
    check('skipped-load: a theme song asked for as a film loads where another played leaves it alone', page.sounding() === 'film1' && page.now() === 'film1' && page.startedItems() === 'film2,film1' && page.counted() === 1 && !page.failed(), page.detail());
    // One page's theme video stopped for the next page's theme song, still on its way, as a film is picked.
    const between = async fixes => {
        const t = await skips(fixes);
        await t.pick(filmItem('themevideo'), THEME_PLAY); await until(() => t.now() === 'themevideo', 9000); await followed();
        await t.pickHeld('info', ...THEMES); await t.ask(film1); t.pm.unhold('playbackInfo');
        while (t.pm.held('playbackInfo')) { await t.info(); }
        await wait(1500);
        t.heard = t.sounding();
        await t.ask(song3); await until(() => t.now() === 'song3', 2000); await followed();
        return t;
    };
    // The theme stopped is reported a second time, from the copy that holds its place: where it was, no fault of Jellyfin's.
    const twiceTold = async fixes => {
        const t = await skips(fixes), said = [];
        t.w.Events.on(t.pm, 'playbackstop', (e, info) => said.push(info.state.PlayState.PositionTicks));
        await t.pick(filmItem('themevideo'), THEME_PLAY); await until(() => t.now() === 'themevideo', 9000); await followed();
        t.elements().find(el => el.getAttribute('src') && !el.paused).currentTime = 40; t.pm.getPlayerState(t.video);
        await t.pickHeld('info', ...THEMES); await t.pick(film1); await until(() => t.now() === 'film1', 9000); await followed();
        t.said = `${said} ${checksOf(t)} ${appliedCount(t.w, 'loading-place')}`;
        return t;
    };
    const [told, judged] = await Promise.all([twiceTold('f=skipped-load,loading-place'), twiceTold('f=skipped-load&c=loading-place')]);
    check('skipped-load: ...the theme video\'s second stop is reported where it was, and isn\'t taken for a lost place', told.said === '400000000,400000000  0' && / 0$/.test(judged.said) && !/bug/.test(judged.said) && !told.failed(), `${told.said} | ${judged.said} | ${told.detail()}`);
    // ...or fades out for its theme video.
    const fading = await skips(EVERY);
    await fading.pick(...THEMES); await until(() => fading.now() === 'theme1', 9000); await followed();
    fading.pm.hold('playbackInfo'); fading.pm.play(Object.assign({}, THEME_PLAY, { items: [filmItem('themevideo')] })).catch(() => {}); await wait(100);
    fading.pm.hold('precheck'); fading.pm.play({ items: [Object.assign({}, film1)], fullscreen: true }).catch(() => {}); await wait(1500);
    fading.pm.release('precheck'); await wait(500);
    fading.pm.unhold('playbackInfo'); while (fading.pm.held('playbackInfo')) { await fading.info(); }
    await until(() => fading.now() === 'film1', 3000); await followed();
    check('skipped-load: a film picked as a theme song fades out for the next page\'s theme video plays', fading.sounding() === 'film1' && fading.now() === 'film1' && !fading.failed(), fading.detail());
    // A Pause pressed then is for what comes next.
    const paused = await skips('f=skipped-load,early-pause');
    await paused.pick(songItem('theme3'), THEME_PLAY); await until(() => paused.now() === 'theme3', 9000); await followed();
    await paused.pickHeld('info', ...THEMES); await wait(1000); paused.pm.playPause(); await paused.info(); await until(() => paused.now() === 'theme1', 9000); await followed();
    check('skipped-load: a Pause pressed as one page\'s theme song has stopped for the next one\'s pauses that one', paused.now() === 'theme1' && !paused.sounding() && paused.audio.paused() && !paused.failed(), paused.detail());
    // Another plugin's player is left as Jellyfin has it then.
    const theirs = await skips('f=skipped-load', { players: p => [p.another('otherplayer'), p.video] });
    await theirs.pick(songItem('theme3'), THEME_PLAY); await until(() => theirs.now() === 'theme3', 9000); await followed();
    await theirs.pickHeld('info', ...THEMES); await wait(1000);
    check('skipped-load: another plugin\'s player isn\'t given a stream between two pages\' theme songs', theirs.pm.getCurrentPlayer().id === 'otherplayer' && !theirs.now() && !theirs.failed(), theirs.detail());
    // ...and as the first of a page's theme songs has ended: pauses the second.
    const second = await skips('f=skipped-load,early-pause'), theirSongs = [songItem('theme1'), songItem('theme2')].map(item => Object.assign(item, { playOptions: { aspectRatio: 'cover', fullscreen: false, enableRemotePlayers: false } }));
    await second.pick(theirSongs[0], Object.assign({}, THEME_PLAY, { items: theirSongs })); await until(() => second.now() === 'theme1', 9000); await followed();
    second.pm.hold('precheck'); second.media.finish(second.audio._mediaElement); await until(() => second.pm.held('precheck'), 9000); second.pm.pause();
    second.pm.unhold('precheck'); second.pm.release('precheck'); await until(() => second.now() === 'theme2' && second.startedItems() === 'theme1,theme2', 9000); await followed();
    check('skipped-load: a Pause pressed between two theme songs of a page pauses the second', second.now() === 'theme2' && second.audio.paused() && !second.failed(), `${second.audio.paused()} ${second.detail()}`);
    const [one, eight, lost] = await Promise.all([between('f=skipped-load'), between(EVERY), between('f=')]);
    check('skipped-load: a film picked as one page\'s theme video has stopped for the next page\'s theme song plays, and so does a song after it', [one, eight].every(t => t.heard === 'film1' && t.sounding() === 'song3' && t.startedItems() === 'themevideo,film1,song3' && !t.failed()), one.detail() + ' | ' + eight.detail());
    check('skipped-load: off: the film is lost, and the theme song plays (the bug)', lost.heard === 'theme1' && !/film1/.test(lost.startedItems()), lost.heard + ' ' + lost.detail());
    // Stopped while it loads, a film can still start (here next-stop is off): no theme song plays beside it.
    const left = await skips('f=skipped-load');
    await left.pickHeld('file', film1); await left.pm.stop(); await wait(500);
    await left.ask(songItem('theme1'), THEME_PLAY);
    const silent = !left.sounding(); await left.file('film1'); await until(() => left.now() === 'film1', 9000); await followed();
    check('skipped-load: a theme song asked for after a Stop as a film loaded doesn\'t play beside the film that starts all the same', silent && left.sounding() === 'film1' && left.startedItems() === 'film1' && left.counted() === 1 && !left.failed(), left.detail());
    await left.pm.stop(); await wait(500); await left.pick(songItem('theme1'), THEME_PLAY); await until(() => left.now() === 'theme1', 9000);
    check('skipped-load: ...and plays once that film is stopped', left.sounding() === 'theme1', left.detail());
    // Android app: a song skipped for a film in the app's player, its own stream still the audio player's: a new
    // quality or a seek doesn't bring it back.
    const skipped = await skips('f=skipped-load', APP);
    await skipped.pick(song1); await until(() => skipped.now() === 'song1', 9000); await followed();
    await skipped.pickHeld('head', song2); await skipped.pick(film1); await skipped.head(); await reloads(skipped);
    check('skipped-load: Android app: a song dropped for a film picked after it isn\'t heard at a new quality or a seek', skipped.exo.played.join() === 'film1' && !skipped.sounding() && !skipped.failed(), skipped.detail());
});
test('skipped-load', async check => {
    // A third pick while the second is fetched, the first one's HEAD answered meanwhile: the player gets a stream
    // back, or playbackManager couldn't stop it, and that pick would be lost. A new quality or a seek until then
    // doesn't play that stream.
    const third = async fixes => {
        const t = await skips(fixes);
        await overSong(t, 'head');
        t.heldBack.info = true; await t.pick(film1); await t.head();
        await reloads(t); t.pm.queue({ items: [songItem('song4')] }); await wait(500); // added, not played instead: a player is current
        t.quietly = t.startedItems() === 'song1' && !t.sounding() && t.now() === 'song2';
        t.heldBack.info = false; await t.pick(song3); await until(() => t.now() === 'song3', 9000);
        return t;
    };
    const thirds = await Promise.all(['f=skipped-load', EVERY].map(third));
    check('skipped-load: a third pick while the second is fetched isn\'t lost, and the skipped song was never heard or announced', thirds.every(t => t.quietly && t.sounding() === 'song3' && t.startedItems() === 'song1,song3' && !t.failed()), thirds.map(t => t.detail()).join(' | '));
    // A HEAD request that fails, and one of an item still wanted.
    const failing = await skips('f=skipped-load');
    await overSong(failing, 'head'); await failing.pick(song3); await until(() => failing.now() === 'song3', 9000); await failing.head(new Error('offline'));
    const wanted = await skips('f=skipped-load');
    await overSong(wanted, 'head'); await wanted.head(); await until(() => wanted.now() === 'song2', 9000);
    check('skipped-load: a skipped song\'s HEAD request failing changes nothing', failing.sounding() === 'song3' && failing.counted() === 1 && !failing.failed(), failing.detail());
    check('skipped-load: a song still wanted plays as its HEAD request is answered', wanted.sounding() === 'song2' && wanted.startedItems() === 'song1,song2' && !wanted.counted(), wanted.detail());
});
test('skipped-load', async check => {
    // A film passed before its element has its source (hls.js still on its way, say): its player's destroy takes the
    // element out of the page, and it would play there. over: picked over another film.
    const run = async (fixes, over) => {
        let go = null;
        const t = await skips(fixes, { updateVideoUrl: () => new Promise(resolve => { go = resolve; }) });
        if (over) { t.pick(film2); await until(() => go, 9000); go(); go = null; await until(() => t.now() === 'film2', 9000); await followed(); }
        await t.pick(film1); await t.pick(song2); await until(() => t.now() === 'song2', 9000);
        go(); await wait(500);
        return t;
    };
    const [on, off, second] = await Promise.all([run('f=skipped-load'), run('f='), run('f=skipped-load', true)]);
    check('skipped-load: ...picked over another film: the same', second.sounding() === 'song2' && second.now() === 'song2' && second.counted() === 1 && !second.failed(), second.detail());
    check('skipped-load: nothing playing, a film passed before its element has a source: never heard', on.sounding() === 'song2' && on.now() === 'song2' && on.counted() === 1 && !on.failed(), on.detail());
    check('skipped-load: off: it plays with the song (the bug)', off.sounding().split(',').length === 2, off.detail());
    // Another film, on an element of its own, played and stopped for a song before the first gets its source.
    const gos = [], t = await skips('f=skipped-load', { updateVideoUrl: () => new Promise(resolve => { gos.push(resolve); }) });
    await t.pick(film1); await t.pick(song2); await until(() => t.now() === 'song2', 9000); await followed();
    t.pick(film2); await until(() => gos.length > 1, 9000); gos[1](); await until(() => t.now() === 'film2', 9000); await followed();
    await t.pick(song3); await until(() => t.now() === 'song3', 9000); await followed();
    gos[0](); await wait(500);
    check('skipped-load: ...another film played and stopped meanwhile: the same', gos.length === 2 && t.sounding() === 'song3' && t.now() === 'song3' && t.counted() === 1 && !t.failed(), t.detail());
});
test('skipped-load', async check => {
    // A film passed that never answers: torn down once, not again at each song after it.
    let destroyed = 0;
    const t = await skips('f=skipped-load', { players: p => {
        const destroy = p.video.destroy;
        p.video.destroy = function () { destroyed++; return destroy.apply(this, arguments); };
        return unanswered('film1').players(p);
    } });
    await t.pick(film1);
    await t.pick(song2); await until(() => t.now() === 'song2', 9000); await followed();
    const once = destroyed;
    await t.pick(song3); await until(() => t.now() === 'song3', 9000);
    check('skipped-load: a film passed is torn down once', once === 1 && destroyed === 1 && t.sounding() === 'song3' && t.counted() === 1, `${once} ${destroyed} ${t.detail()}`);
});
test('skipped-load', async check => {
    // A Live TV channel, its stream opened by the server, loading as something else is picked with nothing playing: a
    // song; another channel, or the same one again (an M3U one's stream then has one id for both); picked over a film,
    // where Jellyfin stops the first for the second. Each stream that doesn't play is closed once: by the fix, as
    // a stop report naming one no start was reported of may not (an M3U one's, someone else watching it).
    const zap = async (fixes, over, second, opts) => {
        const t = await skips(fixes, Object.assign({ live: true }, opts));
        if (over) { t.heldBack.file = false; await t.pick(over); await until(() => t.now() === over.Id, 9000); await followed(); }
        await t.pickHeld('file', station);
        await t.pick(second); await until(() => t.now() === second.Id, 9000); await followed();
        await t.file('film1'); await wait(1500);
        t.playing = t.sounding() + ' ' + t.now(); t.before = t.ends();
        await t.pm.stop(); await wait(1500);
        return t;
    };
    const station2 = Object.assign({}, film2, { Type: 'TvChannel' });
    const [live, liveOff, other, silent, same, overFilm] = await Promise.all([zap('f=skipped-load', null, song2), zap('f=', null, song2), zap('f=skipped-load', null, station2), zap('f=skipped-load', null, station2, { players: unanswered('film1').players }),
        zap('f=skipped-load', null, station2, { shared: true }), zap('f=skipped-load', film2, station2)]);
    check('skipped-load: a channel still loading as a song is picked: the song plays alone, the channel\'s stream closed once, its transcode first', live.playing === 'song2 song2' && live.before === 'encoding 1,close 1' && live.ends() === live.before && live.counted() === 1 && !live.failed(), live.playing + ' ' + live.detail());
    check('skipped-load: ...off: both play, and a Stop ends one (the bug)', liveOff.playing.split(' ')[0].split(',').length === 2 && !!liveOff.sounding(), liveOff.playing + ' ' + liveOff.detail());
    check('skipped-load: ...another channel: it plays, the first one\'s stream closed once, and its own by the Stop\'s report alone', other.playing === 'film2 film2' && other.ends() === 'encoding 1,close 1,report 2' && !other.sounding() && !other.failed(), other.playing + ' ' + other.detail());
    check('skipped-load: ...the same where the first one\'s play is never answered (hls.js\'s, once ended)', silent.playing === 'film2 film2' && silent.ends() === 'encoding 1,close 1,report 2' && !silent.failed(), silent.playing + ' ' + silent.detail());
    check('skipped-load: ...two streams with one id: each ended once', same.playing === 'film2 film2' && same.ends() === 'encoding 1,close 0,report 0' && !same.failed(), same.playing + ' ' + same.detail());
    check('skipped-load: ...picked over a film: each stream closed once, the one that has started by the report', overFilm.playing === 'film2 film2' && /^report 1,encoding 2,close 2,report 3$/.test(overFilm.ends()) && !overFilm.failed(), overFilm.playing + ' ' + overFilm.detail());
    // A radio channel picked over a song, held at its HEAD request, then a film: the audio player, current till the film
    // plays, is given the radio's stream to hold its place (rule 5) without its id, closed already.
    const radio = await skips('f=skipped-load', { live: 'audio' });
    await radio.pick(song1); await until(() => radio.now() === 'song1', 9000); await followed();
    await radio.pickHeld('head', song2); await radio.pickHeld('file', film1); await radio.head(); await wait(500);
    const place = radio.audio.streamInfo;
    newQuality(radio); await until(() => /close/.test(radio.ends()), 9000); // a remote control's: loaded again for nothing, its stream opened anew
    await radio.pick(song3); await until(() => radio.now() === 'song3', 9000); await followed();
    check('skipped-load: a radio channel dropped in the current player: its stream (the second) closed once, and the one opened as its place is loaded again too', radio.ends() === 'report 1,encoding 2,close 2,encoding 3,close 3' && place.item.Id === 'song2' && !place.liveStreamId && radio.sounding() === 'song3' && !radio.failed(), radio.detail());
    // The same, loaded again before the film is picked, the server's answer to that coming after: the same stream.
    const change = await skips('f=skipped-load', { live: 'audio', shared: true });
    await change.pick(song1); await until(() => change.now() === 'song1', 9000); await followed();
    await change.pickHeld('head', song2); change.pm.hold('changeInfo'); newQuality(change); await until(() => change.pm.held('changeInfo'), 9000);
    await change.pickHeld('file', film1); await change.head(); await wait(500);
    const before = change.ends(), handed = change.handed();
    await change.answerChange(); await until(() => change.handed() > handed, 9000); await wait(1500);
    check('skipped-load: ...its new quality\'s stream, asked for before, coming after: not closed a second time', before === 'report 0,encoding 2,close 0' && change.ends().split('close').length === 2 && !change.failed(), before + ' ' + change.detail());
    // Asked for once the channel was dropped: the server opens the stream anew, under the same id.
    const anew = await skips('f=skipped-load', { live: 'audio', shared: true });
    await anew.pick(song1); await until(() => anew.now() === 'song1', 9000); await followed();
    await anew.pickHeld('head', song2); await anew.pickHeld('file', film1); await anew.head(); await wait(500);
    newQuality(anew); await until(() => /3/.test(anew.ends()), 9000).catch(() => {}); await wait(500);
    check('skipped-load: ...asked for after, an M3U channel\'s: opened again under the same id, and closed again', anew.ends() === 'report 0,encoding 2,close 0,encoding 3,close 0' && !anew.failed(), anew.detail());
});
test('skipped-load', async check => {
    // Left alone: a SyncPlay group; another plugin's player.
    // A reload of the item that loads (a quality change) isn't another pick.
    const reload = await skips('f=skipped-load');
    await reload.pick(film1); await until(() => reload.now() === 'film1', 9000);
    await reload.pickHeld('file', film2);
    reload.media.defaultDuration = 180;
    reload.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await until(() => reload.now() === 'film2' && reload.sounding(), 9000); await followed();
    check('skipped-load: a quality change while a film loads drops nothing', reload.now() === 'film2' && reload.startedItems() === 'film1,film2' && !reload.counted() && !reload.failed(), reload.detail());
    const group = await skips('f=skipped-load');
    group.pm.syncPlayEnabled = true; await overSong(group, 'head'); await group.pick(song3); await group.head();
    check('skipped-load: a SyncPlay group is left alone', !group.counted() && group.now() === 'song2', group.detail());
    const joined = await skips('f=skipped-load');
    await overSong(joined, 'head'); joined.pm.syncPlayEnabled = true;
    await joined.pick(song3); await until(() => joined.now() === 'song3', 9000); await joined.head();
    check('skipped-load: a group joined while a song loads: the group\'s song plays on as that one\'s HEAD request is answered', joined.sounding() === 'song3' && joined.now() === 'song3' && !joined.failed(), joined.detail());
    const other = await skips('f=skipped-load', { players: p => [p.another('otherplayer'), p.video] });
    await overSong(other, 'head'); await other.pick(song3); await other.head();
    // Its play is out of sight, its start isn't: a song still loading as it takes a film, nothing playing, is dropped.
    const beside = await skips('f=skipped-load', { players: p => [p.another('otherplayer', 'video'), p.audio, p.video] });
    await beside.pickHeld('file', song2);
    await beside.pick(film1); await until(() => beside.now() === 'film1', 9000); await followed(); await beside.file('song2'); await wait(500);
    check('skipped-load: ...a song that loads as it takes a film isn\'t played beside the film', beside.sounding() === 'film1' && beside.now() === 'film1' && beside.counted() === 1 && !beside.failed(), beside.detail());
    check('skipped-load: another plugin\'s player is left alone', !other.counted() && other.now() === 'song2' && !other.failed(), other.detail());
});
test('skipped-load', async check => {
    // The plays by their numbers. A film picked whose play is held before playbackManager chooses its player (the
    // interceptors, the bitrate test), then a song, which starts; then the film's play goes on. over: a song playing
    // before both.
    const early = async (fixes, over) => {
        const t = await skips(fixes);
        if (over) { await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed(); }
        t.pm.hold('precheck'); await t.ask(film1); t.pm.unhold('precheck');
        await t.pick(song2); await until(() => t.now() === 'song2', 9000); await followed();
        t.pm.release('precheck'); await followed(); await wait(1500);
        t.heard = t.sounding(); t.shown = t.now(); t.said = `${t.detail()} messages ${t.pm.messages}`;
        await t.pm.stop(); await wait(1500);
        t.said += ` | after a Stop ${t.detail()}`;
        return t;
    };
    const kept = t => t.heard === 'song2' && t.shown === 'song2' && !/song2/.test(t.stoppedItems().replace(/song2$/, '')) && !/film1/.test(t.startedItems()) && t.counted() === 1 && !t.failed() && !t.pm.messages.length && !t.sounding() && !t.pm.getCurrentPlayer();
    const [on, over, all, off] = await Promise.all([early('f=skipped-load'), early('f=skipped-load', true), early(EVERY, true), early('f=')]);
    check('skipped-load: a film whose play is held up, a song picked after it and playing: the film is refused before the song is stopped for it, with no message, and a Stop ends the song', kept(on), on.said);
    check('skipped-load: ...the same over a song that played before both', kept(over) && over.startedItems() === 'song1,song2', over.said);
    check('skipped-load: ...and beside the other fixes of a loading item', all.heard === 'song2' && all.shown === 'song2' && !/film1/.test(all.startedItems()) && !all.failed() && !all.sounding(), all.said);
    check('skipped-load: off: the film takes the place of the song picked after it (the bug)', off.shown === 'film1' && /song2/.test(off.stoppedItems()), off.said);
    // A song playing, a film picked and its stream asked for (the song stopped for it), then another song.
    const third = async (fixes, first = song1) => {
        const t = await skips(fixes);
        await t.pick(first); await until(() => t.now() === first.Id, 9000); await followed();
        await t.pickHeld('info', film1); await wait(3000); // the song's stop, with its fade, over
        t.media.defaultDuration = 180; t.pm.unhold('playbackInfo');
        t.pm.play({ items: [Object.assign({}, song2)], fullscreen: true }).catch(() => {});
        await until(() => t.now() === 'song2', 3000).catch(() => {}); await followed();
        t.mid = t.detail();
        await t.info(); await wait(1500);
        return t;
    };
    const [third1, thirdOff, thirdFilm] = await Promise.all([third('f=skipped-load'), third('f='), third(EVERY, film2)]);
    check('skipped-load: a song picked while a film picked over another song is fetched plays, and the film never starts', third1.sounding() === 'song2' && third1.now() === 'song2' && third1.startedItems() === 'song1,song2' && third1.counted() === 1 && !third1.failed(), third1.mid + ' | ' + third1.detail());
    check('skipped-load: ...over a film, beside the other fixes: the same, the film that played reported stopped once', thirdFilm.sounding() === 'song2' && thirdFilm.now() === 'song2' && thirdFilm.startedItems() === 'film2,song2' && thirdFilm.stoppedItems() === 'film2' && !thirdFilm.failed(), thirdFilm.mid + ' | ' + thirdFilm.detail());
    check('skipped-load: off: that song is lost, and the film plays (the bug)', thirdOff.now() === 'film1' && !/song2/.test(thirdOff.startedItems()), thirdOff.mid + ' | ' + thirdOff.detail());
    // The newer pick fails (its PlaybackInfo) before the older one, held up, goes on: the older one plays.
    const failed = await skips('f=skipped-load');
    failed.pm.hold('precheck'); await failed.ask(song1); failed.pm.unhold('precheck');
    await failed.pickHeld('info', film1); failed.pm.unhold('playbackInfo');
    failed.pm.release('playbackInfo', new Error('the server failed')); await followed(); await wait(300);
    failed.pm.release('precheck'); await until(() => failed.now() === 'song1', 3000).catch(() => {}); await followed();
    check('skipped-load: a newer pick that fails before the older one reaches its player: the older one plays', failed.sounding() === 'song1' && failed.now() === 'song1' && !failed.counted() && !failed.failed(), failed.detail());
    // What carries the number, and who sees it: a wrapper of play under the script's reads what the play was given, the
    // players are handed none, and the item's own options keep none (the play's copy of the item: the one handed
    // over, a film played from its start, has no options put on it).
    const under = [];
    const carry = await skips('f=skipped-load', { made: pm => { const play = pm.play; pm.play = function (o) { under.push(String(o.aspectRatio)); return play.apply(this, arguments); }; } });
    const film = Object.assign({}, film1), asked = { items: [film], fullscreen: true };
    const handed = () => carry.pm.streamInfos[carry.pm.streamInfos.length - 1].item; // the play's copy of the film
    carry.media.defaultDuration = 180;
    carry.pm.play(asked).catch(() => {}); await until(() => carry.now() === 'film1', 9000); await followed();
    check('skipped-load: a play\'s number shows to playbackManager alone: not to a wrapper of play under the script\'s, nor to the player, nor in the item\'s options once it is handed over', under.join() === 'undefined' && carry.ratios() === 'undefined' && handed().playOptions.aspectRatio === undefined && film.playOptions === undefined && /^wcf-play-\d+$/.test(asked.aspectRatio) && !carry.failed(), `under ${under} handed ${carry.ratios()} item ${handed().playOptions.aspectRatio} the one handed over ${JSON.stringify(film.playOptions)} options ${asked.aspectRatio}`);
    // The same options played again get the next number, and that play is not taken for the older one.
    carry.pm.play(asked).catch(() => {}); await wait(1500);
    check('skipped-load: the same options played again are a new play', carry.now() === 'film1' && carry.startedItems() === 'film1,film1' && carry.sounding() === 'film1' && !carry.counted(), carry.detail());
    await carry.ask(...THEMES); await wait(500);
    check('skipped-load: theme media keeps what it was given there, and has no number', under.join() === 'undefined,undefined,cover' && carry.ratios() === 'undefined,undefined,cover' && !carry.failed(), `under ${under} handed ${carry.ratios()}`);
    // A film with an intro before it, held up; a song picked after it plays; the intro is refused.
    const intro = await skips('f=skipped-load', { pm: { intros: () => [filmItem('filmintro')] } });
    intro.pm.hold('precheck'); await intro.ask(film1); intro.pm.unhold('precheck');
    await intro.pick(song2); await until(() => intro.now() === 'song2', 9000); await followed();
    intro.pm.release('precheck'); await followed(); await wait(1500);
    check('skipped-load: a film with an intro, held up, and a song picked after it: the intro is refused too', intro.sounding() === 'song2' && intro.now() === 'song2' && intro.startedItems() === 'song2' && intro.counted() === 1 && !intro.failed(), intro.detail());
    const introAlone = await skips('f=skipped-load', { pm: { intros: () => [filmItem('filmintro')] } });
    await introAlone.pick(film1); await until(() => introAlone.now() === 'filmintro', 9000); await followed();
    check('skipped-load: a film with an intro alone: the intro plays, handed no number', introAlone.sounding() === 'filmintro' && introAlone.ratios() === 'undefined' && !introAlone.counted() && !introAlone.failed(), introAlone.detail() + ' ' + introAlone.ratios());
});
// A queue whose first song plays.
const playQueue = async (t, items) => { await t.pick(items[0], { items: items.map(i => Object.assign({}, i)) }); await until(() => t.now() === items[0].Id, 9000); await followed(); };
const queued = async (songs, fixes = 'f=skipped-load') => { const t = await skips(fixes); await playQueue(t, songs); return t; };
test('skipped-load', async check => {
    // Round 2: Next, or the queue's own next song as one ends, held up; a film picked after it plays, and isn't stopped for
    // it. late: the film picked before Jellyfin has asked for that song (it asks for the user first, 3594).
    const heldUp = async how => {
        const t = await queued([song1, song2]), { pm } = t, gate = how === 'late' ? 'user' : 'precheck';
        pm.hold(gate);
        if (how === 'next') { pm.nextTrack(t.audio); } else { t.media.finish(t.audio._mediaElement); }
        await until(() => pm.held(gate) > 0, 9000); pm.unhold(gate);
        await t.pick(film1); await until(() => t.now() === 'film1', 9000); await followed();
        pm.release(gate); await followed(); await wait(3000);
        return t;
    };
    const films = await Promise.all(['next', 'end', 'late'].map(heldUp));
    check('skipped-load: Next, or a song\'s end, held up, and a film picked after it: the film plays on alone', films.every(t => t.sounding() === 'film1' && t.now() === 'film1' && !t.failed()), films.map(t => t.detail()).join(' | '));
    // An entry of the queue clicked twice: played once; with a Stop between the two answers, not at all.
    const twice = async stop => {
        const t = await queued([song1, song2, song3], 'f=skipped-load,next-stop'), { pm } = t, click = () => pm.setCurrentPlaylistItem(pm.playlist[2].PlaylistItemId);
        pm.hold('playbackInfo'); click(); await wait(1500); click(); await until(() => pm.held('playbackInfo') === 2, 9000); await followed();
        t.media.defaultDuration = undefined; await t.info(); if (stop) { await pm.stop(); }
        await t.info(); await t.file('song3'); await wait(1500);
        return t;
    };
    const [once, never] = await Promise.all([twice(false), twice(true)]);
    check('skipped-load: a queue entry clicked twice: its song is handed over once, and plays', once.sounding() === 'song3' && once.handed() === 2 && !once.failed(), once.detail());
    check('skipped-load: ...a Stop as the first click\'s loads: nothing plays, nor when the second\'s comes', !never.sounding() && !never.now() && !never.failed(), never.detail());
    // A film picked, then Next; the server refuses the film: Next's song plays, the queue kept.
    const kept = await queued([song1, song2, song3]);
    await kept.pickHeld('info', film1); kept.media.defaultDuration = 180; await wait(3000); kept.pm.nextTrack(kept.audio); await until(() => kept.pm.held('playbackInfo') === 2, 9000);
    kept.pm.unhold('playbackInfo'); kept.pm.release('playbackInfo', new Error('refused')); await followed(); await wait(500); await kept.info(); await wait(1500);
    check('skipped-load: a film picked, then Next, the film refused by the server: the next song plays, the queue kept', kept.sounding() === 'song2' && kept.now() === 'song2' && kept.pm.playlist.length === 3 && !kept.failed(), `queue ${kept.pm.playlist.length} ${kept.detail()}`);
    // A song ended, the next one being fetched: an entry clicked then, or a film picked, plays alone, and a film after both.
    const between = async (...picks) => {
        const t = await queued([song1, song2, song3]), { pm } = t;
        pm.hold('playbackInfo'); t.media.finish(t.audio._mediaElement); await until(() => pm.held('playbackInfo') > 0, 9000); await followed(); pm.unhold('playbackInfo');
        for (const p of picks) {
            if (p === 'entry') { pm.setCurrentPlaylistItem(pm.playlist[2].PlaylistItemId); await wait(picks.length > 1 ? 0 : 3000); } else { await t.pick(p); }
        }
        await wait(3000); await t.info(); await wait(1500);
        return t;
    };
    const [entry, film, both] = await Promise.all([between('entry'), between(film1), between('entry', film1)]);
    // The same, a film picked then, and the server refusing it, the song come or refused before: nothing plays, and the queue and the now-playing bar are let go of.
    const neither = async (first, song) => {
        const t = await queued([song1, song2]), { pm } = t, refuse = () => { pm.release('playbackInfo', new Error('refused')); return followed(); };
        pm.hold('playbackInfo'); t.media.finish(t.audio._mediaElement); await until(() => pm.held('playbackInfo') > 0, 9000); await followed();
        await t.pickHeld('info', film1); await wait(1500);
        if (song === 'come') { await t.info(); } else { await refuse(); }
        await wait(500); await refuse(); await wait(1500);
        return t;
    };
    const gone = await Promise.all([neither('song', 'come'), neither('song', 'refused')]);
    check('skipped-load: ...a film picked then, and refused by the server, the song come or refused before it: nothing plays, the queue let go of', gone.every(t => !t.sounding() && !t.now() && !t.pm.getCurrentPlayer() && !t.pm.playlist.length && !t.failed()), gone.map(t => `queue ${t.pm.playlist.length} ${t.detail()}`).join(' | '));
    check('skipped-load: a song ended and the next one being fetched, a queue entry clicked, or a film picked, or both: the last one plays alone', entry.sounding() === 'song3' && entry.now() === 'song3' && [film, both].every(t => t.sounding() === 'film1' && t.now() === 'film1' && !t.failed()), [entry, film, both].map(t => t.detail()).join(' | '));
});
test('skipped-load', async check => {
    // Round 1 of the review. A channel picked, its stream opened by the server, then a song.
    const live = await skips('f=skipped-load', { live: true });
    await live.pickHeld('info', film1); live.pm.unhold('playbackInfo');
    await live.pick(song2); await until(() => live.now() === 'song2', 9000); await followed();
    await live.info(); await wait(1500);
    check('skipped-load: a Live TV channel picked before a song, its stream come after: not handed to its player, and closed once', live.handed() === 1 && live.sounding() === 'song2' && live.ends() === 'encoding 1,close 1' && live.counted() === 1 && !live.failed(), live.detail());
    // Next, the coming song being fetched (the audio player current with no stream), then a film: the film plays alone,
    // the press's song older. Without the fix the film is lost (Jellyfin's).
    const next = async fixes => {
        const t = await queued([song1, song2], fixes);
        t.pm.hold('playbackInfo'); t.pm.nextTrack(); await wait(3000); t.pm.unhold('playbackInfo');
        await t.ask(film1); await t.info(); await wait(1500);
        return t;
    };
    const [nextOn, nextOff] = await Promise.all([next('f=skipped-load'), next('f=')]);
    check('skipped-load: a film picked while Next\'s song is fetched: the film plays alone; off, it is lost', nextOn.sounding() === 'film1' && nextOn.now() === 'film1' && nextOff.sounding() === 'song2' && !nextOn.failed(), nextOn.detail() + ' | off ' + nextOff.detail());
    // The other way round: a film picked over a queue, being fetched or loading its file, then Next, Previous or an entry
    // of the queue: that song plays alone, the queue kept, and a Stop ends it. Then with next-stop on, a Stop as that
    // song is fetched: nothing plays. And refused by the server: nothing plays, the bar and the queue let go of.
    const press = async ([fixes, what, how, then]) => {
        const t = await skips(fixes), { pm } = t;
        t.media.defaultDuration = 180;
        pm.play({ items: [song1, song2, song3].map(s => Object.assign({}, s)), startIndex: 1, fullscreen: true }).catch(() => {});
        await until(() => t.now() === 'song2', 9000); await followed();
        await t.pickHeld(what, film1); await wait(3000); t.media.defaultDuration = 180;
        const waits = pm.held('playbackInfo'); pm.hold('playbackInfo');
        if (how === 'entry') { pm.setCurrentPlaylistItem(pm.playlist[2].PlaylistItemId); } else { pm[how](t.audio); }
        await until(() => pm.held('playbackInfo') > waits, 9000).catch(() => {}); await followed();
        if (then === 'stop') { await pm.stop(); }
        if (what === 'info') { await t.info(); }
        pm.unhold('playbackInfo');
        if (then === 'refused') { pm.release('playbackInfo', new Error('refused')); } else if (pm.held('playbackInfo')) { pm.release('playbackInfo'); }
        await followed(); await t.file('film1'); await wait(1500);
        t.playing = `${t.sounding()} ${t.now()} ${pm.playlist.length}`;
        await pm.stop(); await wait(1500);
        return t;
    };
    const ways = ['info', 'file'].flatMap(what => [['nextTrack', 'song3'], ['previousTrack', 'song1'], ['entry', 'song3']].map(([how, song]) => [what, how, song]));
    const wrongWays = (await Promise.all(ways.map(async ([what, how, song]) => {
        const t = await press(['f=skipped-load', what, how]);
        return t.playing === `${song} ${song} 3` && !t.sounding() && !t.failed() ? '' : `${what} ${how}: ${t.playing} ${t.detail()}`;
    }))).filter(Boolean);
    check('skipped-load: a film picked over a queue as it is fetched or loads, then Next, Previous or a queue entry: that song plays alone, the queue kept, and a Stop ends it', !wrongWays.length, wrongWays.join(' | '));
    const ended = await Promise.all(['info', 'file'].flatMap(what => ['stop', 'refused'].map(then => press(['f=skipped-load,next-stop', what, 'nextTrack', then]))));
    check('skipped-load: ...a Stop as that song is fetched, or the server refusing it: nothing plays, the queue let go of', ended.every(t => t.playing === ' null 0' && !t.pm.getCurrentPlayer() && !t.failed()), ended.map(t => `${t.playing} ${t.detail()}`).join(' | '));
    // The song playing ends as a film is fetched: the next one, Jellyfin's own doing, isn't the user's press. And a trailer
    // from the web, with no Id, whose end Jellyfin doesn't mark (playbackmanager.js v12.4 3563).
    for (const trailer of [false, true]) {
        const own = await queued([song1, song2]);
        if (trailer) { own.audio.streamInfo.item = Object.assign({}, own.audio.streamInfo.item, { Id: undefined, ServerId: undefined }); } // the fake plays none
        own.pm.hold('precheck'); await own.ask(film1); own.pm.unhold('precheck');
        own.media.finish(own.audio._mediaElement); await until(() => own.now() === 'song2', 9000); await followed();
        own.pm.release('precheck'); await followed(); await wait(3000);
        check(`skipped-load: a ${trailer ? 'web trailer' : 'song'} ending into the next one as a film is fetched: the film plays all the same`, own.sounding() === 'film1' && own.now() === 'film1' && !own.failed(), own.detail());
    }
    // A newer pick that another plugin's player plays is no failed one: the older song, fetched meanwhile, isn't played.
    const other = await skips('f=skipped-load', BOOKS);
    await other.pick(song1); await until(() => other.now() === 'song1', 9000); await followed();
    await other.pickHeld('info', song2); await wait(3000); other.pm.unhold('playbackInfo');
    await other.pick(book); await until(() => other.now() === 'songbook1', 9000); await followed(); await wait(500);
    await other.info(); await wait(1500);
    check('skipped-load: a newer pick played by another plugin\'s player: the older song fetched meanwhile isn\'t played beside it', other.sounding() === 'songbook1' && other.now() === 'songbook1' && other.counted() === 1 && !other.failed(), other.detail());
    // A song playing, a film picked and handed to the video player, then something else as the film's file loads: it
    // plays alone (rule 8). Without the fix it is lost (Jellyfin's, 3617), and the film plays.
    const loading = async (fixes, item) => {
        const t = await skips(fixes, BOOKS);
        await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed();
        await t.pickHeld('file', film1); t.media.defaultDuration = 180; await t.ask(item); await wait(1500);
        t.gone = !t.w.document.querySelector('video') && !t.w.document.body.classList.contains('hide-scroll');
        await t.file('film1'); await wait(1500);
        return t;
    };
    const loads = await Promise.all([loading('f=skipped-load', song2), loading('f=', song2), loading('f=skipped-load', book), loading('f=', book)]);
    check('skipped-load: a song, or another plugin\'s book, picked as a film picked over a playing song loads its file: it plays alone, the film dropped, its box out of the page', [loads[0], loads[2]].every((t, i) => t.gone && t.sounding() === ['song2', 'songbook1'][i] && t.now() === t.sounding() && t.counted() === 1 && !t.failed()), loads.map(t => t.detail()).join(' | '));
    check('skipped-load: ...off: the pick is lost, and the film plays', [loads[1], loads[3]].every(t => t.sounding() === 'film1' && t.now() === 'film1'), loads.map(t => t.detail()).join(' | '));
    // A film playing, another picked and being fetched, then a song: Jellyfin stops nothing for the song (rule 8), so the
    // video player is torn down there (seen live on 12.4: its box and hide-scroll stayed). Not for a third film.
    const boxes = await Promise.all([song2, filmItem('film3')].map(async item => {
        const t = await skips('f=skipped-load');
        await t.pick(film1); await until(() => t.now() === 'film1', 9000); await followed();
        await t.pickHeld('info', film2); await wait(3000); t.pm.unhold('playbackInfo');
        t.destroyed = 0; const destroy = t.video.destroy; t.video.destroy = function () { t.destroyed++; return destroy.apply(this, arguments); };
        await t.pick(item); await until(() => t.now() === item.Id, 9000); await followed();
        t.box = !!t.w.document.querySelector('.videoPlayerContainer');
        return t;
    }));
    check('skipped-load: a song picked as a second film is fetched: the video player\'s box doesn\'t stay in the page', !boxes[0].box && boxes[0].destroyed === 1 && boxes[0].sounding() === 'song2' && !boxes[0].failed(), boxes[0].detail());
    check('skipped-load: ...a third film goes on in it', boxes[1].box && !boxes[1].destroyed && boxes[1].sounding() === 'film3' && !boxes[1].failed(), boxes[1].detail());
    // A song playing, a film picked, then another song, which the server refuses: nothing plays, as without the fix, and
    // the queue and the now-playing bar let go of the first song.
    const refused = await skips('f=skipped-load');
    await refused.pick(song1); await until(() => refused.now() === 'song1', 9000); await followed();
    await refused.pickHeld('info', film1); await wait(3000); await refused.pickHeld('info', song2);
    refused.pm.unhold('playbackInfo'); refused.pm.release('playbackInfo'); refused.pm.release('playbackInfo', new Error('refused')); await followed(); await wait(1500);
    check('skipped-load: a song picked as a film picked over a playing song is fetched fails: nothing plays, and the queue is let go of, once',
        !refused.sounding() && !refused.pm.playlist.length && !refused.pm.getCurrentPlayer() && refused.pm.stops.filter(info => !info.nextItem).length === 1 && !refused.failed(), `${refused.pm.playlist.length} ${refused.detail()}`);
    // A song playing, a channel picked, then another song as the channel's stream is opened: the song plays alone, and the channel's stream is closed. Without the fix the song is lost
    // (Jellyfin's), and the channel plays.
    const tuned = async (fixes, twice) => {
        const t = await skips(fixes, { live: true });
        await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed();
        await t.pickHeld('info', station); await wait(3000); t.pm.unhold('playbackInfo');
        await t.ask(song2); if (twice) { await t.ask(songItem('song3')); }
        await t.info(); await wait(1500);
        t.playing = t.sounding() + ' ' + t.now();
        await t.pm.stop(); await wait(1500);
        return t;
    };
    const [tunedOn, tunedOff, tunedTwice] = await Promise.all([tuned('f=skipped-load'), tuned('f='), tuned('f=skipped-load', true)]);
    check('skipped-load: ...and so with two songs picked as it is opened: the second plays', tunedTwice.playing === 'song3 song3' && tunedTwice.ends() === 'encoding 1,close 1' && !tunedTwice.sounding() && !tunedTwice.failed(), tunedTwice.playing + ' ' + tunedTwice.detail());
    check('skipped-load: a song picked as a channel picked over a playing song is opened: the song plays alone, the channel\'s stream closed, and a Stop ends it; off, it is lost', tunedOn.playing === 'song2 song2' && tunedOff.playing === 'film1 film1' && !tunedOn.sounding() && tunedOn.ends() === 'encoding 1,close 1' && tunedOn.counted() === 1 && !tunedOn.failed(), tunedOn.playing + ' ' + tunedOn.detail() + ' | off ' + tunedOff.playing + ' ' + tunedOff.detail());
    // A channel has a number as anything else: picked first and answered late, it is refused where the players are
    // asked, no stream of it opened yet; picked last, the song before it is.
    const late = async (first, second) => {
        const t = await skips('f=skipped-load', { live: true });
        t.pm.hold('precheck'); await t.ask(first); t.pm.unhold('precheck');
        await t.pick(second); await until(() => !!t.now(), 9000); await followed();
        t.pm.release('precheck'); await followed(); await wait(1500);
        return t;
    };
    const [stale, staleSong] = await Promise.all([late(station, song2), late(song1, station)]);
    check('skipped-load: a channel picked before a song and answered late isn\'t played over the song', stale.sounding() === 'song2' && stale.now() === 'song2' && stale.counted() === 1 && !stale.failed(), stale.detail());
    check('skipped-load: ...and a song picked before a channel and answered late isn\'t played over the channel', staleSong.sounding() === 'film1' && staleSong.now() === 'film1' && staleSong.counted() === 1 && !staleSong.failed(), staleSong.detail());
    // A pick made while a film loads, or a channel is fetched, plays, and a still older one, held up, is
    // refused.
    const forgotten = async (item, what) => {
        const t = await skips('f=skipped-load', { live: item === station });
        await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed();
        t.pm.hold('precheck'); await t.ask(songItem('song3')); t.pm.unhold('precheck');
        await t.pickHeld(what, item); await wait(3000); t.pm.unhold('playbackInfo');
        if (what === 'file') { t.media.defaultDuration = 180; }
        await t.ask(song2);
        if (what === 'file') { await t.file('film1'); } else { await t.info(); }
        await until(() => t.now() === 'song2', 9000); await followed();
        t.pm.release('precheck'); await followed(); await wait(1500);
        return t;
    };
    const kept = await Promise.all([forgotten(film1, 'file'), forgotten(station, 'info')]);
    check('skipped-load: a pick made while a film loads plays, and a still older one, held up, doesn\'t play over it; so does one made while a channel is fetched',
        kept.every(t => t.sounding() === 'song2' && t.now() === 'song2' && t.counted() === 2 && !t.failed()) && kept[1].ends() === 'encoding 1,close 1', kept.map(t => t.detail()).join(' | '));
    // Android app: a film picked for the app's player, its list held up, then a song: the film isn't opened over it.
    const app = await skips('f=skipped-load', APP);
    await app.pickHeld('info', film1); app.pm.unhold('playbackInfo');
    await app.pick(song2); await until(() => app.now() === 'song2', 9000); await followed();
    await app.info(); await wait(1500);
    check('skipped-load: Android app: a film picked for the app\'s player before a song isn\'t opened over the song', !app.exo.played.length && app.sounding() === 'song2' && app.counted() === 1 && !app.failed() && film1.playOptions === undefined, `${app.exo.played} ${app.detail()}`);
});
test('skipped-load', async check => {
    // A film with an intro pressed twice, then a song picked. Each press's intro has its own number (from the
    // film's options, playbackmanager.js v12.4 2353, 2366, on that press's copy of the film). The first press's
    // stream, asked of the server before the song was picked, comes after the second press was refused as older than
    // the song: withheld too, as older. The song alone plays, whether it has started by then or not.
    const twins = async (fixes, started) => {
        const t = await introTwice(fixes);
        t.pm.release('precheck'); await followed();
        t.pm.unhold('precheck'); t.pm.unhold('playbackInfo');
        t.pm.play({ items: [songItem('song9')] }).catch(() => {});
        await until(() => t.loading().length > 0, 30000);
        if (started) { await t.arriveAll(); }
        t.pm.release('precheck'); await followed();
        while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        return t;
    };
    const runs = await Promise.all([twins('f=skipped-load', false), twins('f=skipped-load', true), twins('f=next-stop,skipped-load', false)]);
    check('skipped-load: a film with an intro pressed twice, then a song picked, the first press\'s stream coming last: the song alone plays',
        runs.every(t => t.startedItems() === 'song9' && t.w.document.querySelectorAll('video').length === 0), runs.map(t => `videos ${t.w.document.querySelectorAll('video').length} ${t.detail()}`).join(' | '));
});
test('skipped-load', async check => {
    // A film's Play pressed twice on its page, the server having an intro for it. The page hands over its one item at
    // both presses (itemDetails v12.4 1973-1976), and an intro has its play's number from that item alone
    // (playbackmanager.js 2353, 2357): each press is handed a copy of the item, so that its intro reads its own
    // (shared: a number for each play, step 1). The older press's intro is refused, whichever is asked about first; one
    // intro plays, and a Stop ends it. Both presses are on their way before the video player has an element: handed
    // both, it makes two, and the Stop ends one.
    const twice = async (fixes, newerFirst) => {
        const sheet = sheetHeld(), t = await introFilm(fixes, { players: sheet.players });
        await heldBeforeAsked(t);
        if (newerFirst) { t.pm.unhold('precheck'); } // the second press is asked about first
        t.pm.play({ items: [t.item] }).catch(() => {});
        await until(() => t.pm.held('precheck') + t.pm.held('playbackInfo') > 1, 30000);
        await letOn(t);
        sheet.come(); await t.arriveAll();
        const videos = () => Array.from(t.w.document.querySelectorAll('video'));
        t.once = `started ${t.startedItems()} videos ${videos().length} playing ${videos().filter(el => !el.paused).length} skipped ${appliedCount(t.w, 'skipped-load')}`;
        await t.pm.stop(); await followed(); await t.arriveAll();
        t.after = `current ${!!t.pm.getCurrentPlayer()} videos ${videos().length} playing ${videos().filter(el => !el.paused).length} failed ${t.w.__webClientFixes.failed}`;
        return t;
    };
    const runs = await Promise.all([twice('f=skipped-load', false), twice('f=next-stop,skipped-load', false), twice('f=skipped-load', true), twice('f=next-stop,skipped-load', true)]);
    check('skipped-load: a film with an intro, its one item pressed twice, both presses on their way before the player has an element: one intro plays, the older press\'s refused, and a Stop ends it; whichever press is asked about first, with next-stop and without',
        runs.every(t => t.once === 'started film0 videos 1 playing 1 skipped 1' && t.after === 'current false videos 0 playing 0 failed '), runs.map(t => `${t.once}; after the Stop: ${t.after}`).join(' | '));
    check('skipped-load: ...the page\'s own item is left as it was handed over', runs.every(t => t.item.playOptions === undefined), runs.map(t => JSON.stringify(t.item.playOptions)).join(' | '));
    // From a place (Resume), no intro is asked for (getIntros, 265-270): the item is handed on as it is, each press's
    // options taking the last one's place on it (2353), which loading-place tells an opening by.
    const resumed = await introFilm('f=skipped-load', { slow: false });
    await resumed.pick(resumed.item, { startPositionTicks: 600000000 });
    await letOn(resumed); await resumed.arriveAll();
    check('skipped-load: ...a film played from a place is handed on as it is: its item is the one its player is handed', resumed.startedItems() === 'film1' && resumed.pm.streamInfos.length === 1 && resumed.pm.streamInfos[0].item === resumed.item && !!resumed.item.playOptions,
        `started ${resumed.startedItems()} handed ${resumed.pm.streamInfos.length} same ${resumed.pm.streamInfos[0] && resumed.pm.streamInfos[0].item === resumed.item}`);
});
test('skipped-load', async check => {
    // A song (or a film) picked, held at what (precheck: before playbackManager chooses its player), then a book of
    // another plugin's player, its play marked (as DogEar marks its own: aspectRatio) or not. The book alone plays, and
    // its player's stream keeps the mark. over: a song that played before both.
    const after = async (fixes, what, more, { first = song2, over, early } = {}) => {
        const t = await besideBooks(fixes);
        if (over) { await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed(); }
        if (what === 'precheck') { t.pm.hold('precheck'); await t.ask(first); t.pm.unhold('precheck'); } else { await t.pickHeld(what, first); }
        if (what === 'file') { await until(() => t.loading().length, 9000); }
        await wait(over ? 3000 : 0);
        if (early) { await t.pickHeld('info', book, more); await t.file(first.Id); await wait(500); t.mid = t.sounding() + t.startedItems(); }
        t.media.defaultDuration = 180; t.pm.unhold('playbackInfo');
        if (early) { await t.info(); } else { await t.pick(book, more); }
        await until(() => t.now() === 'songbook1', 9000); await followed();
        t.left = t.loading().length;
        if (what === 'precheck') { t.pm.release('precheck'); } else if (what === 'info') { await t.info(); } else if (what === 'head') { await t.head(); } else { await t.file(first.Id); }
        await followed(); await wait(1500);
        t.heard = t.sounding(); t.shown = t.now(); t.said = t.detail() + ' handed ' + t.ratios();
        await t.pm.stop(); await wait(1500);
        t.said += ` | after a Stop ${t.detail()}`;
        return t;
    };
    const alone = t => t.heard === 'songbook1' && t.shown === 'songbook1' && !/song2|film1/.test(t.startedItems()) && !t.stoppedItems().replace(/^song1,/, '').replace('songbook1', '') && !t.sounding() && t.counted() === 1 && !t.failed();
    for (const [what, opts, name] of [['precheck', {}, 'a song held up before its player is chosen'], ['info', {}, 'a song being fetched'], ['info', { over: true }, 'a song being fetched, picked over another that played'],
        ['head', {}, 'a song waiting for its HEAD request'], ['file', {}, 'a song loading its file'], ['file', { first: film1 }, 'a film loading its file']]) {
        const [marked, plain, all, off] = await Promise.all([after('f=skipped-load', what, MARK, opts), after('f=skipped-load', what, {}, opts), after(EVERY, what, MARK, opts), after('f=', what, MARK, opts)]);
        check(`skipped-load: ${name}, then another plugin's book whose play has its mark: the book alone plays, with its mark, and a Stop ends it`, alone(marked) && /dogear-1-1$/.test(marked.ratios()), marked.said);
        check('skipped-load: ...the same for a book whose play has none', alone(plain), plain.said);
        check('skipped-load: ...and beside the other fixes of a loading item', all.heard === 'songbook1' && all.shown === 'songbook1' && !all.sounding() && !all.failed(), all.said);
        check('skipped-load: ...off: the other plays too, or in its place (the bug)', off.heard !== 'songbook1', off.said);
        if (what === 'file') { check('skipped-load: ...its load ended as the book starts', !marked.left && !plain.left && off.left === 1, `${marked.left} ${plain.left} ${off.left}`); }
    }
    const early = await after('f=skipped-load', 'file', MARK, { early: true });
    check('skipped-load: ...a song whose file comes as the book is fetched isn\'t played', !early.mid && alone(early), early.mid + ' ' + early.said);
});
test('skipped-load', async check => {
    // A play with another plugin's mark is never refused, whatever was picked or stopped since: that plugin ends it.
    const older = await besideBooks(EVERY);
    older.pm.hold('precheck'); await older.ask(book, MARK); older.pm.unhold('precheck');
    await older.pick(song2); await until(() => older.now() === 'song2', 9000); await followed();
    older.pm.release('precheck'); await until(() => older.now() === 'songbook1', 9000); await followed();
    check('skipped-load: another plugin\'s marked play that comes after a newer song reaches its player all the same', older.now() === 'songbook1' && older.sounding() === 'songbook1' && !older.counted() && !older.failed(), older.detail());
    // One that fails gives the newest place back: the older song, held up, plays.
    const failed = await besideBooks('f=skipped-load');
    failed.pm.hold('precheck'); await failed.ask(song2); failed.pm.unhold('precheck');
    await failed.pickHeld('info', book, MARK); failed.pm.unhold('playbackInfo');
    failed.pm.release('playbackInfo', new Error('the server failed')); await followed(); await wait(300);
    failed.pm.release('precheck'); await until(() => failed.now() === 'song2', 3000).catch(() => {}); await followed();
    check('skipped-load: another plugin\'s marked play that fails: the older song, held up, plays', failed.sounding() === 'song2' && failed.now() === 'song2' && !failed.counted() && !failed.failed(), failed.detail());
    // Theme media picked first is no play of the user's: the mark of its own keeps it uncounted.
    const theme = await besideBooks('f=skipped-load');
    await theme.pickHeld('info', ...THEMES); theme.pm.unhold('playbackInfo');
    await theme.pick(book, MARK); await until(() => theme.now() === 'songbook1', 9000); await followed();
    await theme.info(); await wait(1500);
    check('skipped-load: a theme song being fetched, then another plugin\'s marked book: the book alone plays', theme.sounding() === 'songbook1' && theme.now() === 'songbook1' && theme.counted() === 1 && !theme.failed(), theme.detail());
});
test('skipped-load', async check => {
    // Round 1 of this fix's review. A film loading its file, then a book: the film never begins to play, or it would
    // ask for the video page, which would then show nothing.
    const film = await besideBooks('f=skipped-load');
    await film.pickHeld('file', film1); await until(() => film.loading().length, 9000);
    const el = film.loading()[0]; let began = 0; el.addEventListener('playing', () => { began++; });
    await film.pickHeld('info', book, MARK);
    const left = film.loading().length;
    await film.file('film1'); await wait(500);
    film.media.defaultDuration = 180; film.pm.unhold('playbackInfo'); await film.info(); await until(() => film.now() === 'songbook1', 9000); await followed();
    check('skipped-load: a film loading as a book is picked is ended before it begins to play', !left && !began && film.sounding() === 'songbook1' && film.startedItems() === 'songbook1' && film.counted() === 1 && !film.failed(), `${left} ${began} ${film.detail()}`);
    // A channel picked before a song and fetched as that one loads: the song plays, the channel's stream closed.
    const tuned = await skips('f=skipped-load', { live: true });
    await tuned.pickHeld('info', station); tuned.pm.unhold('playbackInfo');
    await tuned.pickHeld('file', song2); await until(() => tuned.loading().length, 9000);
    tuned.media.defaultDuration = 180; await tuned.info(); await tuned.file('song2'); await until(() => tuned.now(), 9000).catch(() => {}); await followed();
    check('skipped-load: a channel picked before a song, its stream come as the song loads: the song plays', tuned.sounding() === 'song2' && tuned.now() === 'song2' && tuned.ends() === 'encoding 1,close 1' && !tuned.failed(), tuned.detail());
});
test('skipped-load', async check => {
    // A radio channel loading where a song played, its file come as that player fades out for a film picked: Jellyfin
    // had read the state for the stop's report by then, without the channel's stream, not started yet.
    for (const fixes of ['skipped-load', 'next-stop', 'skipped-load,next-stop']) {
        const t = await skips('f=' + fixes, { live: 'audio' });
        await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed();
        await t.pickHeld('file', song2); await until(() => t.loading().length, 9000);
        t.media.defaultDuration = 180; t.pm.play({ items: [Object.assign({}, film1)], fullscreen: true }).catch(() => {});
        await until(() => !t.audio._callbacks || !(t.audio._callbacks.stopped || []).length, 3000).catch(() => {});
        const loading = t.loading().length; await t.file('song2');
        await until(() => t.now() === 'film1', 9000); await followed(); await wait(1500);
        check(`skipped-load: a radio channel whose file comes as its player fades out for a film (${fixes}): its stream closed once`, loading === 1 && t.ends() === 'report 1,encoding 2,close 2' && !t.failed(), `${loading} ${t.detail()}`);
    }
    // A channel another device watches too (an M3U one: one id), picked over a film, then another film as it loads, its
    // play answering after: Jellyfin has that late start (next-stop lets it), and a Stop then doesn't close it again.
    const late = await channelLoads('f=next-stop', film2, { shared: true });
    late.pm.hold('playbackInfo'); await late.ask(filmItem('film3')); await wait(1500);
    const starts = late.startedItems(), ends = late.ends();
    await late.pm.stop(); await wait(1500);
    check('skipped-load: a channel closed as another item was picked, reported started late: a Stop doesn\'t close it again', /film1$/.test(starts) && ends === 'report 0,encoding 2,close 0' && late.ends() === ends && !late.failed(), `${starts} ${ends} ${late.detail()}`);
    // Left as Jellyfin has it: the fixes watching only, and another plugin's player.
    const watched = await channelLoads('f=&w=next-stop', film2);
    await watched.pm.stop(watched.pm.getCurrentPlayer()); const atStop = watched.ends(); await wait(1500);
    check('skipped-load: a channel stopped as it loads, next-stop only watching: Jellyfin\'s report names it', atStop === 'report 1,report 2' && !watched.failed(), `${atStop} ${watched.detail()}`);
    check('skipped-load: ...its load answering then, the bug seen and the fix back on: its stream closed too, as that report may not have', watched.ends() === 'report 1,report 2,encoding 2,close 2', watched.detail());
    const others = await besideBooks('f=skipped-load,next-stop'), other = others.pm.getPlayers().find(p => p.id === 'dogearplayer');
    liveChannels(others, [other]);
    await bookLoads(others); others.pm._currentPlayer = other;
    const read = others.pm.getPlayerState(other).PlayState.LiveStreamId;
    check('skipped-load: another plugin\'s player loading a channel: its state left as it is', read === 'live1' && !others.failed(), String(read));
    // The page closed as a channel loads: over a film, whose player jellyfin-web then stops (its onAppClose, at
    // beforeunload); over nothing, or a song, where it reports nothing of the channel's; and just after a Stop, the
    // server still ending the transcode. No answer comes to anything sent then. The stream is closed all the same, once.
    const closing = async (over, act = () => {}) => {
        const t = await channelLoads('f=skipped-load', over), { fetch } = t.w;
        t.w.fetch = function () { const answer = fetch.apply(this, arguments); answer.catch(() => {}); return new t.w.Promise(() => {}); };
        await act(t);
        t.w.dispatchEvent(new t.w.Event('beforeunload')); t.w.dispatchEvent(new t.w.Event('pagehide')); await followed(); await wait(300);
        return t;
    };
    const reports = t => t.w.addEventListener('beforeunload', () => { t.w.Events.trigger(t.pm, 'playbackstop', [{ player: t.video, state: t.pm.getPlayerState(t.video) }]); });
    const [gone, none, song, halted] = await Promise.all([closing(film2, reports), closing(null), closing(song1), closing(film2, t => t.pm.stop())]);
    check('skipped-load: the page closed as a channel loads: its stream closed without waiting for an answer', gone.ends() === 'report 1,encoding 2,close 2' && !gone.failed(), gone.detail());
    check('skipped-load: ...with nothing playing before, or a song', none.ends() === 'encoding 1,close 1' && song.ends() === 'encoding 1,close 1' && !none.failed() && !song.failed(), `${none.detail()} ${song.detail()}`);
    check('skipped-load: ...just after a Stop, the transcode\'s end unanswered', halted.ends() === 'report 1,encoding 2,close 2' && !halted.failed(), halted.detail());
    const plays = await skips('f=skipped-load', { live: true });
    await plays.pick(station); await until(() => plays.now(), 9000); await followed();
    plays.w.dispatchEvent(new plays.w.Event('pagehide')); await wait(300);
    check('skipped-load: ...once it plays: left to jellyfin-web\'s own report', !plays.ends() && !plays.failed(), plays.detail());
});
test('skipped-load', async check => {
    // Another page of jellyfin-web's opened as a channel loads: the page left sends a pagehide of its own (viewManager.js
    // v12.4 dispatchViewEvent), and the channel plays. The browser's own, the page kept to come back to: the channel is
    // closed, so back there it is stopped.
    const view = await channelLoads('f=skipped-load,next-stop');
    viewEvent(view.w.document.body, 'pagehide'); await wait(300);
    const early = view.ends(); await view.file('film1'); await until(() => view.now() === 'film1', 9000); await followed();
    check('skipped-load: a channel still loading as another page is opened isn\'t closed: it plays', !early && !view.ends() && view.sounding() === 'film1' && !view.failed(), early + ' ' + view.detail());
    const reloads = t => { t.reloads = 0; t.w._virtualConsole.removeAllListeners('jsdomError'); t.w._virtualConsole.on('jsdomError', e => { if (/navigation/.test(e.message)) { t.reloads++; } }); };
    const back = async (t, persisted = true) => {
        reloads(t);
        for (const type of ['pagehide', 'pageshow']) { t.w.dispatchEvent(new t.w.PageTransitionEvent(type, { persisted })); }
        await followed(); await wait(1500); // past a stop's fade-out
        return t;
    };
    for (const fixes of ['f=skipped-load', 'f=next-stop', 'f=skipped-load,next-stop']) {
        for (const over of [null, song1, film2]) {
            const t = await back(await channelLoads(fixes, over)), closed = t.ends(), again = t.reloads;
            t.w.dispatchEvent(new t.w.PageTransitionEvent('pageshow', { persisted: true }));
            check(`skipped-load: ...the page left as it loads, and come back to (${fixes}, over ${over ? over.Id : 'nothing'}): its stream closed once, and the page loaded anew, once`,
                closed.split('close').length === 2 && again === 1 && t.reloads === 1 && !t.failed(), `${closed} ${again} ${t.reloads} ${t.detail()}`);
        }
    }
    const plays = await skips('f=skipped-load', { live: true });
    await plays.pick(station); await until(() => plays.now(), 9000); await back(plays);
    const beside = await channelLoads('f=next-stop'); // skipped-load off: the song starts beside the channel
    await beside.pick(song1); await until(() => beside.now() === 'song1', 9000); await followed(); await back(beside);
    check('skipped-load: ...not one whose channel plays, nor where a song picked since does: nothing is stopped', !plays.reloads && !beside.reloads && !plays.ends() && beside.ends() === 'encoding 1,close 1' &&
        beside.now() === 'song1' && beside.sounding() === 'song1' && !beside.failed(), `${plays.reloads} ${beside.reloads} ${beside.ends()} ${beside.detail()}`);
    // Chromium before 84 refuses keepalive for a request it must ask another origin's leave for: sent without it there,
    // with it to the page's own server. Safari, which has no WeakRef before 14.1 either, takes it.
    const old = async (address, browser) => {
        const t = await channelLoads('f=skipped-load'), { fetch } = t.w, { getUrl } = t.w.ApiClient;
        t.w.WeakRef = undefined; t.kept = [];
        Object.defineProperty(t.w.navigator, 'userAgent', { get: () => 'Mozilla/5.0 ' + browser, configurable: true });
        t.w.ApiClient.getUrl = (...args) => getUrl(...args).replace('http://srv', address);
        t.w.fetch = function (url, init) {
            if (!/ActiveEncodings|LiveStreams/.test(url)) { return fetch.apply(this, arguments); }
            t.kept.push(init.method + ' ' + init.keepalive);
            return t.w.Promise.reject(new t.w.TypeError('Failed to fetch')); // failed for any other reason: not tried again
        };
        await t.pick(film2); await followed(); await wait(300);
        return t;
    };
    const chrome = n => `(Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${n}.0.3987.122 Safari/537.36`;
    const safari = '(iPad; CPU OS 13_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1 Mobile/15E148 Safari/604.1';
    const sent = await Promise.all([old('http://other', chrome(80)), old('http://srv', chrome(80)), old('http://other', chrome(84)), old('http://other', chrome(143)), old('http://other', safari)]);
    check('skipped-load: an older Chromium, the server at another address: the channel\'s stream closed all the same, once, by a request it takes; by one that outlives the page elsewhere',
        sent.map(t => t.kept.join()).join(' ') === 'DELETE false,POST false' + ' DELETE true,POST true'.repeat(4) && !sent.some(t => t.failed()), sent.map(t => t.kept.join()).join(' '));
});
test('skipped-load', async check => {
    // Round 2. A song loading where another played, its file come as that player's stop fades out for the next pick.
    const fading = async (next, more) => {
        const t = await besideBooks('f=skipped-load');
        await overSong(t, 'file'); await until(() => t.loading().length, 9000);
        t.media.defaultDuration = 180; t.pm.play(Object.assign({ items: [Object.assign({}, next)], fullscreen: true }, more)).catch(() => {});
        await until(() => t.pm.stops > 0 || !t.audio._callbacks || !(t.audio._callbacks.stopped || []).length, 3000).catch(() => {});
        t.atStop = t.loading().length; await t.file('song2');
        await until(() => t.now() === next.Id, 9000); await followed(); await wait(1500);
        return t;
    };
    for (const t of await Promise.all([fading(film1), fading(book, MARK)])) {
        const last = t.startedItems().split(',').pop();
        check(`skipped-load: a song whose file comes as its player fades out for ${last} isn't started`, t.atStop === 1 && t.startedItems() === 'song1,' + last && t.sounding() === last && t.now() === last && t.counted() === 1 && !t.failed(), `${t.atStop} ${t.detail()}`);
    }
    // A converted film waiting for hls.js, on its way the first time a page needs it, as a book is picked: hls.js comes
    // before the book does. The film, its element out of the page, isn't started.
    const late = await besideBooks('f=skipped-load', { profile: FILMS_CONVERTED });
    const waiting = holdHls(late);
    late.media.defaultDuration = 180;
    late.pm.play({ items: [Object.assign({}, film1)], fullscreen: true }).catch(() => {}); await until(() => waiting.length, 9000);
    await late.pickHeld('info', book, MARK); waiting.forEach(fn => fn()); await wait(500);
    const mid = late.sounding() + late.startedItems();
    late.pm.unhold('playbackInfo'); await late.info(); await until(() => late.now() === 'songbook1', 9000); await followed();
    check('skipped-load: a converted film whose hls.js comes once a book was picked isn\'t started out of the page', waiting.length === 1 && !mid && late.sounding() === 'songbook1' && late.startedItems() === 'songbook1' && !late.video._hlsPlayer && !late.failed(), `${waiting.length} ${mid} ${late.detail()}`);
});
test('skipped-load', async check => {
    // The final round. A book loading in another plugin's player as a song is picked, over a song that played (over) or
    // nothing; the book starts while the song is fetched. The song isn't played beside it: nothing here may end the book.
    const raced = async (over, more, next = song3) => {
        const t = await besideBooks('f=skipped-load');
        if (over) { await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed(); }
        await t.pickHeld('file', book, more); await until(() => t.loading().length, 9000);
        t.pm.hold('playbackInfo'); await t.ask(next); await wait(2500);
        await bookStarts(t);
        t.media.defaultDuration = 180; t.pm.unhold('playbackInfo'); if (t.pm.held('playbackInfo')) { await t.info(); }
        await wait(1500);
        t.heard = t.sounding(); t.shown = t.now(); t.said = t.detail();
        await t.pm.stop(); await wait(1500);
        return t;
    };
    for (const t of await Promise.all([raced(true, MARK), raced(true, {}), raced(false, MARK), raced(false, {}), raced(true, MARK, film1)])) {
        check('skipped-load: a song or film picked as another plugin\'s book loads, fetched once the book has started: the book alone plays, and a Stop ends it', t.heard === 'songbook1' && t.shown === 'songbook1' && !t.sounding() && !t.pm.getCurrentPlayer() && t.counted() === 1 && !t.failed(), t.said + ' | after a Stop ' + t.detail());
    }
    // A song picked as a book plays, which playbackManager stops for it, plays as ever.
    const plain = await besideBooks('f=skipped-load');
    await plain.pick(book, MARK); await until(() => plain.now() === 'songbook1', 9000); await followed();
    await plain.pick(song3); await until(() => plain.now() === 'song3', 9000); await followed();
    check('skipped-load: a song picked as another plugin\'s book plays takes its place', plain.sounding() === 'song3' && plain.startedItems() === 'songbook1,song3' && !plain.counted() && !plain.failed(), plain.detail());
    // A converted film, then another film in the same player, the first one's hls.js coming last.
    const profile = { DirectPlayProfiles: [{ Type: 'Video', Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac' }], TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming' }] };
    const two = await skips('f=skipped-load', { profile }), waiting = holdHls(two);
    two.media.defaultDuration = 180;
    two.pm.play({ items: [Object.assign({}, film1, { Container: 'mkv' })], fullscreen: true }).catch(() => {}); await until(() => waiting.length, 9000);
    await two.pick(film2); await until(() => two.now() === 'film2', 9000); await followed();
    waiting.forEach(fn => fn()); await wait(1500);
    check('skipped-load: a converted film whose hls.js comes once a newer film plays in the same player isn\'t started beside it', waiting.length === 1 && two.sounding() === 'film2' && two.now() === 'film2' && two.startedItems() === 'film2' && !two.failed(), `${waiting.length} ${two.detail()}`);
});
test('skipped-load', async check => {
    // Round 5. A book loading in another plugin's player as a song or film is picked, whose player has it, held at what
    // (its HEAD request or its file) as the book starts: it isn't played beside the book.
    const raced = async (what, next = song3, over) => {
        const t = await besideBooks('f=skipped-load');
        if (over) { await t.pick(song1); await until(() => t.now() === 'song1', 9000); await followed(); }
        await bookLoads(t);
        await t.pickHeld(what, next); if (what === 'file') { await until(() => t.loading().length > 1, 9000); }
        await bookStarts(t);
        if (what === 'head') { t.media.defaultDuration = 180; await t.head(); } else { await t.file(next.Id); }
        await wait(1500);
        t.heard = t.sounding(); t.shown = t.now(); t.said = t.detail();
        await t.pm.stop(); await wait(1500);
        return t;
    };
    for (const t of await Promise.all([raced('file'), raced('head'), raced('file', film1), raced('file', song3, true)])) {
        check('skipped-load: a song or film picked as another plugin\'s book loads, still loading as the book starts: the book alone plays, and a Stop ends it', t.heard === 'songbook1' && t.shown === 'songbook1' && !t.sounding() && !t.pm.getCurrentPlayer() && t.counted() === 1 && !t.failed(), t.said + ' | after a Stop ' + t.detail());
    }
    // The book's stream being changed (a new quality) as the song reaches its player: it plays all the same.
    const changing = await besideBooks('f=skipped-load');
    await bookLoads(changing);
    await changing.pickHeld('info', song3); changing.pm.unhold('playbackInfo');
    await bookStarts(changing);
    changing.media.defaultDuration = undefined; newQuality(changing); await until(() => changing.loading().length, 9000);
    const other = changing.pm.getCurrentPlayer(), change = other.streamInfo.started;
    changing.media.defaultDuration = 180; await changing.info(); await changing.file('songbook1'); await wait(1500);
    check('skipped-load: a song fetched as a book\'s stream is being changed isn\'t played beside it', !change && changing.sounding() === 'songbook1' && changing.now() === 'songbook1' && changing.startedItems() === 'songbook1' && changing.counted() === 1 && !changing.failed(), `${change} ${changing.detail()}`);
    // A converted film waiting for hls.js, then a book or a song that plays; hls.js comes, and its playlist fails.
    for (const next of [book, song2]) {
        const t = await besideBooks('f=skipped-load', { profile: FILMS_CONVERTED }), waiting = holdHls(t);
        t.media.defaultDuration = 180;
        t.pm.play({ items: [Object.assign({}, film1)], fullscreen: true }).catch(() => {}); await until(() => waiting.length, 9000);
        await t.pick(next, next === book ? MARK : {}); await until(() => t.now() === next.Id, 9000); await followed();
        t.Hls.hold = true; waiting.forEach(fn => fn()); await wait(300);
        t.Hls.instances.forEach(h => h.fail({ type: 'networkError', fatal: true, response: { code: 404 } })); await wait(1500);
        check(`skipped-load: a dropped film whose late hls.js fails isn't shown as playing over ${next.Id}`, waiting.length === 1 && t.Hls.instances.length === 1 && t.sounding() === next.Id && t.now() === next.Id && t.startedItems() === next.Id && !t.failed(), `${waiting.length} ${t.Hls.instances.length} ${t.detail()}`);
    }
});
test('skipped-load', async check => {
    // Rounds 6 to 8. A film loading its file as a theme song starts in another plugin's player: the film plays.
    const theme = await besideBooks('f=skipped-load');
    await theme.pickHeld('info', songItem('songbook2'), THEME_PLAY); theme.pm.unhold('playbackInfo');
    await theme.pickHeld('file', film1); await until(() => theme.loading().length, 9000);
    await theme.info(); await theme.file('songbook2'); await wait(1000);
    theme.media.defaultDuration = 180; await theme.file('film1'); await until(() => theme.now() === 'film1', 5000).catch(() => {}); await followed();
    check('skipped-load: a film loading as a theme song starts in another plugin\'s player isn\'t dropped for it', /songbook2/.test(theme.startedItems()) && /film1/.test(theme.startedItems()) && !theme.failed(), theme.detail());
    // A book that a song was picked after, the song fetched once the book has started and been paused: silence stays.
    const paused = await besideBooks('f=skipped-load');
    await bookLoads(paused);
    await paused.pickHeld('info', song3); paused.pm.unhold('playbackInfo');
    await bookStarts(paused); paused.pm.pause();
    paused.media.defaultDuration = 180; await paused.info(); await wait(1000);
    check('skipped-load: a song fetched once a book has started and been paused isn\'t played', !paused.sounding() && paused.now() === 'songbook1' && !paused.failed(), paused.detail());
    // The book starts, and a Stop comes at once (waited for to the ms): nothing plays, not the song either.
    const stopped = await besideBooks('f=skipped-load');
    await bookLoads(stopped);
    await stopped.pickHeld('file', song3); await until(() => stopped.loading().length > 1, 9000);
    stopped.file('songbook1'); for (let i = 0; i < 5000 && !stopped.startedItems(); i++) { await wait(1); } await stopped.pm.stop();
    stopped.media.defaultDuration = 180; await stopped.file('song3'); await wait(1500);
    check('skipped-load: a song loading as a book starts, stopped at once, doesn\'t play', stopped.startedItems() === 'songbook1' && !stopped.sounding() && !stopped.pm.getCurrentPlayer() && !stopped.failed(), stopped.detail());
    // A channel fetched once the book has started: not played either, its stream closed.
    const tuned = await besideBooks('f=skipped-load', { live: true });
    await bookLoads(tuned);
    await tuned.pickHeld('info', station); tuned.pm.unhold('playbackInfo');
    await bookStarts(tuned);
    tuned.media.defaultDuration = 180; await tuned.info(); await wait(1000);
    check('skipped-load: a channel fetched once a book has started isn\'t played beside it, its stream closed', tuned.sounding() === 'songbook1' && tuned.now() === 'songbook1' && tuned.ends() === 'encoding 1,close 1' && !tuned.failed(), tuned.detail());
});
test('skipped-load', async check => {
    // The final round after round 8. DogEar's player not there, a marked book plays in Jellyfin's audio player, and is
    // a play like any other: the last of two picked plays, alone, and a Stop ends it. first, held at what, then next.
    const run = async (first, what, next, plays, over) => {
        const t = await skips('f=skipped-load'), more = item => (item === book ? MARK : {});
        if (over) { await t.pick(film1); await until(() => t.now() === 'film1', 9000); await followed(); }
        if (what === 'precheck') { t.pm.hold('precheck'); await t.ask(first, more(first)); t.pm.unhold('precheck'); } else { await t.pickHeld(what, first, more(first)); t.pm.unhold('playbackInfo'); }
        if (what === 'file') { await until(() => t.loading().length, 9000); }
        await wait(3000);
        t.media.defaultDuration = 180; await t.ask(next, more(next)); await wait(3000);
        if (what === 'precheck') { t.pm.release('precheck'); } else if (what === 'info') { await t.info(); } else { await t.file(first.Id); }
        await wait(4000);
        t.right = t.sounding() === plays && t.now() === plays; t.said = `${first.Id} at ${what}, ${next.Id}: ${t.detail()}`;
        await t.pm.stop(); await wait(1500);
        return t;
    };
    const cases = [[book, 'precheck', song3], [book, 'info', song3], [book, 'info', film2], [film2, 'precheck', book], [film2, 'info', book], [film2, 'file', book], [book, 'file', song3], [book, 'file', film2]];
    for (const t of await Promise.all(cases.flatMap(c => [run(...c, c[2].Id), run(...c, c[2].Id, true)]))) {
        check('skipped-load: a marked book in Jellyfin\'s audio player counts as any other play', t.right && !t.sounding() && !t.failed(), t.said + ' | after a Stop ' + t.detail());
    }
});
test('skipped-load', async check => {
    // The last rounds. A converted song waiting for hls.js, then another item picked, which plays; hls.js comes,
    // and its playlist fails. Where it took the playing song's element, the one <audio>, Jellyfin hears of it (an error,
    // or its retry), or a silent song stays shown as playing. A film or a book plays on, still the one a Stop reaches.
    const fails = async item => {
        const t = await besideBooks('f=skipped-load', { head: url => Promise.resolve(/song2/.test(url) ? 'application/x-mpegurl' : 'audio/mpeg') }), waiting = holdHls(t);
        await t.pick(song2); await until(() => waiting.length, 9000);
        await t.pick(item, item === book ? MARK : {}); await until(() => t.now() === item.Id, 9000); await followed();
        t.Hls.hold = true; waiting.forEach(fn => fn()); await wait(300);
        t.Hls.instances.forEach(h => h.fail({ type: 'networkError', fatal: true, response: { code: 404 } })); await wait(1500);
        t.said = `${t.Hls.instances.length} errors ${t.pm.errors.length} ${t.detail()}`;
        return t;
    };
    const song = await fails(song3);
    check('skipped-load: a skipped song whose late hls.js took the element of the song playing, then failed: Jellyfin hears of the failure', song.pm.errors.length > 0 && !song.failed(), song.said);
    for (const next of [film1, book]) {
        const t = await fails(next), last = next.Id;
        check(`skipped-load: ...${last} picked after it: it plays on, as the one a Stop reaches`, !t.pm.errors.length && t.sounding() === last && t.now() === last && !/song2/.test(t.startedItems()) && !t.failed(), t.said);
    }
});
test('skipped-load', async check => {
    // The third final round. A book plays in another plugin's player, another is picked there, then a song or film as that
    // one loads its file: playbackManager stops that player for it, and reports the book stopped so as started. The song
    // plays: only an item picked with that player not current, which playbackManager stops nothing for, gives way.
    const run = async (what, next, fixes = 'f=skipped-load') => {
        const t = await besideBooks(fixes), second = songItem('songbook2');
        await t.pick(book, MARK); await until(() => t.now() === 'songbook1', 9000); await followed();
        await t.pickHeld('file', second, { aspectRatio: 'dogear-2-2' }); await until(() => t.loading().length, 9000);
        t.media.defaultDuration = 180;
        if (what === 'file') { await t.pickHeld('file', next); await wait(2500); await t.file(next.Id); } else if (what === 'info') { await t.pickHeld('info', next); t.pm.unhold('playbackInfo'); await wait(2500); t.media.defaultDuration = 180; await t.info(); } else { await t.pick(next); }
        await wait(2500);
        t.heard = t.sounding(); t.shown = t.now(); t.said = `${what} ${t.detail()}`;
        await t.pm.stop(); await wait(1500);
        return t;
    };
    for (const next of [song3, film1]) {
        for (const t of await Promise.all([run('', next), run('info', next), run('file', next), run('', next, EVERY)])) {
            check(`skipped-load: ${next.Id} picked over a book that loads where another played: it alone plays, and a Stop ends it`, t.heard === next.Id && t.shown === next.Id && !t.sounding() && !t.failed(), t.said + ' | after a Stop ' + t.detail());
        }
    }
    // Two songs picked at once as the second book loads: the first of them, which that player was stopped for, plays (the
    // other finds it with no stream, and is lost: 3617).
    const twice = await besideBooks('f=skipped-load');
    await twice.pick(book, MARK); await until(() => twice.now() === 'songbook1', 9000); await followed();
    await twice.pickHeld('file', songItem('songbook2'), { aspectRatio: 'dogear-2-2' }); await until(() => twice.loading().length, 9000);
    twice.media.defaultDuration = 180;
    for (const item of [song3, song2]) { twice.pm.play({ items: [Object.assign({}, item)], fullscreen: true }).catch(() => {}); await wait(50); }
    await wait(4000);
    check('skipped-load: two songs picked at once over a book that loads where another played: one of them plays', /^song[23]$/.test(twice.sounding()) && twice.now() === twice.sounding() && !twice.failed(), twice.detail());
    // Next, from a song to a film, which has no number, then a book as that film loads and no player is current.
    const next = await besideBooks('f=skipped-load');
    next.media.defaultDuration = 180; next.pm.play({ items: [Object.assign({}, song1), Object.assign({}, film1)], fullscreen: true }).catch(() => {});
    await until(() => next.now() === 'song1', 9000); await followed();
    next.media.defaultDuration = undefined; next.pm.nextTrack(); await until(() => next.loading().length, 9000);
    next.pm._currentPlayer = null; // as stale-player leaves it
    next.media.defaultDuration = 180; await next.pick(book, MARK); await until(() => next.now() === 'songbook1', 9000); await followed();
    await next.file('film1'); await wait(1500);
    check('skipped-load: a film of Next\'s loading as a book starts isn\'t played beside it', next.sounding() === 'songbook1' && next.now() === 'songbook1' && !next.failed(), next.detail());
});
test('skipped-load', async check => {
    // The fourth final round. The page's first film, whose <video> waits for a style sheet (htmlVideoPlayer/plugin.js
    // v12.4 1803-1806), then a song; the sheet comes while the song is fetched. The film never begins to play, or it
    // would open the video page.
    const sheet = sheetHeld(), t = await skips('f=skipped-load', { players: sheet.players });
    await t.pickHeld('file', film1); const none = !t.video._mediaElement && !t.loading().length;
    await t.pickHeld('info', song3); t.pm.unhold('playbackInfo');
    t.media.defaultDuration = undefined; sheet.come(); await until(() => t.loading().length, 9000);
    let began = 0; const el = t.loading()[0]; if (el) { el.addEventListener('playing', () => { began++; }); }
    await t.info(); await t.file('song3'); await until(() => t.now() === 'song3', 9000); await followed();
    await t.file('film1'); await wait(1500);
    check('skipped-load: the page\'s first film, dropped before its element was there, is ended as the song is handed over', none && !!el && !began && t.sounding() === 'song3' && t.now() === 'song3' && !t.failed(), `${none} ${!!el} ${began} ${t.detail()}`);
});
test('skipped-load', async check => {
    // Round 3: which press a failure is of. A queue entry clicked twice, the first refused by the server and the second
    // answered; two entries, the later one refused as the one before it is still on its way: the other one plays.
    const refused = async second => {
        const t = await queued([song1, song2, song3]), { pm } = t, click = i => pm.setCurrentPlaylistItem(pm.playlist[i].PlaylistItemId);
        pm.hold(second ? 'precheck' : 'playbackInfo'); click(1); await wait(500);
        if (second) { pm.unhold('precheck'); pm.hold('playbackInfo'); click(2); } else { click(1); }
        await until(() => pm.held('playbackInfo') === (second ? 1 : 2), 9000); await followed();
        pm.unhold('playbackInfo'); pm.release('playbackInfo', new Error('refused')); await followed(); await wait(500);
        if (second) { pm.release('precheck'); await followed(); } else { await t.info(); }
        await wait(1500);
        return t;
    };
    const presses = await Promise.all([refused(false), refused(true)]);
    check('skipped-load: two queue entries clicked, or one twice, and one of the two refused by the server: the other plays', presses.every(t => t.sounding() === 'song2' && t.now() === 'song2' && !t.failed()), presses.map(t => t.detail()).join(' | '));
    // An end Jellyfin makes no Next for (films, "Play next episode automatically" off), and one it tells twice (a book of
    // another plugin's player next): a Next from the keyboard, which names no player, in what is picked then is the user's.
    const keyed = async how => {
        const t = await skips('f=skipped-load', Object.assign({ pm: { nextEpisodeAutoPlay: how !== 'off' } }, BOOKS)), items = how === 'off' ? [film1, film2] : [song1, book];
        await playQueue(t, items);
        t.media.finish(t.elements().filter(el => el.getAttribute('src') && !el.paused)[0]);
        if (how === 'off') { await wait(1500); } else { await until(() => t.now() === 'songbook1', 9000); await followed(); }
        await playQueue(t, [song2, song3]);
        t.pm.nextTrack(); await wait(3000);
        return t;
    };
    const keys = await Promise.all([keyed('off'), keyed('twice')]);
    check('skipped-load: Next from the keyboard in an album picked after an end with no next item played, or told twice: the next song plays', keys.every(t => t.sounding() === 'song3' && t.now() === 'song3' && !t.failed()), keys.map(t => t.detail()).join(' | '));
    // Next to a book of that player's; later a film picked over an album, then Next, refused: nothing plays, all let go of.
    const later = await besideBooks('f=skipped-load'), { pm } = later;
    await playQueue(later, [song1, book]);
    pm.nextTrack(later.audio); await until(() => later.now() === 'songbook1', 9000); await followed();
    await playQueue(later, [song2, song3]);
    await later.pickHeld('info', film1); await wait(3000); pm.nextTrack(later.audio); await until(() => pm.held('playbackInfo') === 2, 9000); await followed();
    await later.info(); pm.unhold('playbackInfo'); pm.release('playbackInfo', new Error('refused')); await wait(1500);
    check('skipped-load: Next to another plugin\'s book, and later a film, then Next, refused by the server: nothing plays, the queue let go of', !later.sounding() && !later.now() && !pm.getCurrentPlayer() && !pm.playlist.length && !later.failed(), `queue ${pm.playlist.length} ${later.detail()}`);
});
test('skipped-load', async check => {
    // The API client asks the server for the user anew after a change of their settings: Jellyfin's own Next comes a while
    // after the song's end, and after whatever a fix asks for. A song picked meanwhile plays.
    const t = await skips('f=skipped-load', { userAsked: resolve => resolve() }), { pm } = t;
    await playQueue(t, [song1, song2]);
    pm.hold('user'); t.media.finish(t.audio._mediaElement); await until(() => pm.held('user'), 9000); await followed();
    pm.hold('playbackInfo'); pm.play({ items: [song3] }); await until(() => pm.held('playbackInfo'), 9000); await followed();
    pm.unhold('user'); pm.release('user'); await followed(); pm.unhold('playbackInfo');
    while (pm.held('playbackInfo')) { pm.release('playbackInfo'); await followed(); }
    await wait(3000);
    check('skipped-load: a song picked before the queue\'s own next one, the user asked for late: the song picked plays', t.sounding() === 'song3' && t.now() === 'song3' && !t.failed(), t.detail());
});
test('skipped-load', async check => {
    // Another asks for the user as the song ends (still-watching does), and has its answer after Jellyfin's Next has come. A
    // Next on a keyboard (it names no player) in the turn of that answer, in another queue by then, is the user's, and
    // plays. A film next, in another player, has a second playbackstop, after Jellyfin's Next.
    for (const next of [song2, film1]) {
        const answers = [], t = await skips('f=skipped-load', { userAsked: resolve => answers.push(resolve) }), { pm } = t;
        await playQueue(t, [song1, next]);
        t.media.finish(t.audio._mediaElement);
        await until(() => t.sounding() === next.Id, 9000);
        await playQueue(t, [film2, song3]);
        const asked = answers.length;
        answers.forEach(answer => answer());
        await turns();
        pm.nextTrack();
        await wait(3000);
        check('skipped-load: Next pressed as another\'s question for the user is answered, after Jellyfin\'s own next item, ' + next.Id + ': the queue\'s next one plays', asked === (next === film1 ? 2 : 1) && t.sounding() === 'song3' && t.now() === 'song3' && !t.failed(), t.detail());
    }
});
test('skipped-load', async check => {
    // Round 4: Jellyfin's own Next is told in the turn it comes in. An end it makes none after that counts (a page's second
    // theme song, a Stop just after), and later a Next from the keyboard in an album picked since: the user's.
    const keyed = async how => {
        const t = await skips('f=skipped-load,next-stop'), { pm } = t;
        if (how === 'theme') { await t.pick(...THEMES); await until(() => t.now() === 'theme1', 9000); await followed(); } else { await playQueue(t, [song1, song2]); pm.hold('user'); }
        t.media.finish(t.audio._mediaElement);
        if (how === 'theme') { await until(() => t.now() === 'theme2', 9000); } else { await until(() => pm.held('user'), 9000); await pm.stop(); pm.unhold('user'); pm.release('user'); }
        await followed(); await playQueue(t, [song2, song3]);
        pm.nextTrack(); await wait(3000);
        return t;
    };
    const keys = await Promise.all([keyed('theme'), keyed('stopped')]);
    check('skipped-load: a theme song\'s end, or one with a Stop just after, then an album, and Next from the keyboard: its next song plays', keys.every(t => t.sounding() === 'song3' && t.now() === 'song3' && !t.failed()), keys.map(t => t.detail()).join(' | '));
    // In a hidden page, whose timers come late: a film refused by the server, and Next's song come within that second.
    const hidden = await queued([song1, song2, song3]);
    await hidden.pickHeld('info', film1); hidden.media.defaultDuration = 180; await wait(3000); hidden.pm.nextTrack(hidden.audio); await until(() => hidden.pm.held('playbackInfo') === 2, 9000);
    const timer = hidden.w.setTimeout; hidden.w.setTimeout = function (fn, ms, ...more) { return timer.call(hidden.w, fn, Math.max(ms || 0, 1000), ...more); };
    hidden.pm.unhold('playbackInfo'); hidden.pm.release('playbackInfo', new Error('refused')); await turns(); hidden.pm.release('playbackInfo'); await turns(); hidden.w.setTimeout = timer; await wait(3000);
    check('skipped-load: a film refused by the server as Next\'s song comes, the page hidden: the song plays, the queue kept', hidden.sounding() === 'song2' && hidden.now() === 'song2' && hidden.pm.playlist.length === 3 && !hidden.failed(), `queue ${hidden.pm.playlist.length} ${hidden.detail()}`);
    // A song's end goes on to a book of another plugin's player, that one's to the next song; then two films, both refused.
    const both = await besideBooks('f=skipped-load'), { pm } = both, refuse = async () => { pm.release('playbackInfo', new Error('refused')); await followed(); };
    await playQueue(both, [song1, book, song2]);
    for (const id of ['songbook1', 'song2']) { both.media.finish(both.lastElement()); await until(() => both.now() === id, 9000); await followed(); }
    await both.pickHeld('info', film1); await wait(3000); await both.pickHeld('info', film2); pm.unhold('playbackInfo'); await refuse(); await refuse(); await wait(1500);
    check('skipped-load: a queue gone on by itself to another plugin\'s book and past it, then two films, both refused by the server: nothing plays, the queue let go of', !both.sounding() && !both.now() && !pm.getCurrentPlayer() && !pm.playlist.length && !both.failed(), `queue ${pm.playlist.length} ${both.detail()}`);
    // An entry with that plugin's mark, a Stop as it is fetched, a song, and the entry again: the first click's play is
    // refused, the second one's goes on.
    const marked = await besideBooks('f=skipped-load,next-stop'), books = marked.pm;
    const click = () => { books.playlist[1].playOptions = { fullscreen: true, aspectRatio: 'dogear-9-9' }; books.setCurrentPlaylistItem(books.playlist[1].PlaylistItemId); };
    await playQueue(marked, [song1, song2]);
    books.hold('precheck'); click(); await wait(500); await books.stop(); await followed();
    books.unhold('precheck'); await playQueue(marked, [song3, song2]);
    click(); await until(() => marked.now() === 'song2', 9000); await followed();
    const once = marked.handed(); books.release('precheck'); await wait(3000);
    check('skipped-load: a queue entry with another plugin\'s mark clicked, a Stop, and clicked again: the first click\'s play goes no further', once === marked.handed() && marked.sounding() === 'song2' && !marked.failed(), `${once} ${marked.detail()}`);
});
