// ================================================================ skipped-load (not reported)
'use strict';
const {
    appliedCount, filmItem, followed, jellyfinPlayback, songItem, test, THEME_PLAY, until, wait
} = require('../shared');

// jellyfin-web 12.4's playbackManager and players (jellyfinPlayback) in a browser where hls.js may play a stream: the
// audio player's HEAD request goes through the page's fetch. held.head: such a request waits for head(); held.file:
// an element's file waits for file(id). pick(item): playbackManager.play, as far as the player's play, or, with
// held.info, the server's PlaybackInfo (info(): the oldest let go). sounding(): the items heard, in the page or out
// of it. now(): what playbackManager has playing. opts.live: what the video player is handed is a channel's stream.
async function skips(fixes, opts = {}) {
    const heads = [], held = { head: false, file: false, info: false }, seen = [];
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
                    return play.apply(this, arguments);
                };
            });
            return list;
        },
        // A channel's stream, as the server's PlaybackInfo has it: over the fix's wrapper.
        made: (pm, { video }) => {
            if (!opts.live) { return; }
            const play = video.play;
            video.play = function (s) { s.liveStreamId = 'live1'; return play.apply(this, arguments); };
        }
    }));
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
    // pick, held at what (head, file or info) as it is made.
    const pickHeld = async (what, item, more) => { held[what] = true; await pick(item, more); held[what] = false; };
    return Object.assign(t, {
        heldBack: held, pick, pickHeld, file,
        head: async error => { const answer = heads.shift(); if (answer) { answer(error); } await followed(); await wait(50); },
        info: async () => { t.pm.release('playbackInfo'); await followed(); await wait(50); },
        sounding: () => t.elements().filter(el => el.getAttribute('src') && !el.paused && el.readyState > 0).map(itemOf).join(),
        now: () => { const p = t.pm.getCurrentPlayer(); return p && p.streamInfo ? p.streamInfo.item.Id : null; },
        handed: () => seen.length,
        counted: () => appliedCount(t.w, 'skipped-load'), failed: () => t.w.__webClientFixes.failed.join(),
        detail: () => `sounding ${t.sounding()} now ${t.now()} current ${t.pm.getCurrentPlayer() && t.pm.getCurrentPlayer().id} starts ${t.startedItems()} stopped ${t.stoppedItems()} handed ${seen} counted ${t.counted()} failed ${t.failed()}`
    });
}
// A new quality and a seek, as a remote control asks for them: each has the current player load what it has again.
const reloads = async t => {
    t.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 1000000 }); await wait(500);
    t.pm.seek(600000000); await wait(500);
};
const [song1, song2, song3, film1, film2] = [songItem('song1'), songItem('song2'), songItem('song3'), filmItem('film1'), filmItem('film2')];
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
        const t = await skips(fixes, { app: true, players: p => [p.exo, p.audio, p.video] });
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
        const waiting = [];
        const t = await skips(fixes, { head: url => Promise.resolve(/song2/.test(url) ? 'application/x-mpegurl' : 'audio/mpeg') });
        const later = t.w.setTimeout;
        t.w.setTimeout = function (fn) { if (/new Hls\(/.test(String(fn))) { waiting.push(fn); return 0; } return later.apply(this, arguments); };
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
    const waiting = [], late = await skips('f=skipped-load', { head: url => (/song2/.test(url) ? Promise.resolve('application/x-mpegurl') : late.w.fetch(url, { method: 'HEAD' }).then(() => 'audio/mpeg')) });
    const later = late.w.setTimeout;
    late.w.setTimeout = function (fn) { if (/new Hls\(/.test(String(fn))) { waiting.push(fn); return 0; } return later.apply(this, arguments); };
    await overSong(late, 'head'); await late.pickHeld('head', song3); await late.pickHeld('info', film1); await late.head();
    const place = late.now(), came = waiting.length; waiting.forEach(fn => fn()); await until(() => late.sounding() === 'song2', 9000); await wait(500);
    const n = late.handed(); late.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 1000000 }); await wait(1000);
    check('skipped-load: a song that starts late in a player whose place was held: a new quality loads', came === 1 && place === 'song3' && late.now() === 'song2' && late.handed() === n + 1 && !late.failed(), `${came} ${place} ${n} ${late.handed()} ${late.detail()}`);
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
    const photo = { name: 'Photo Player', type: 'mediaplayer', id: 'photoplayer', isLocalPlayer: true, shown: 0, play() { this.shown++; return Promise.resolve(); }, stop: () => Promise.resolve(), canPlayMediaType: type => type === 'Photo' };
    const t = await skips('f=skipped-load', { players: p => [p.audio, p.video, photo] });
    await t.pickHeld('file', song2);
    photo.play({ items: [{ Id: 'photo1', MediaType: 'Photo' }], startIndex: 0 }); await followed();
    await t.file('song2'); await until(() => t.now() === 'song2', 9000); await followed();
    check('skipped-load: a photo opened while a song loads: the song plays', photo.shown === 1 && t.sounding() === 'song2' && t.startedItems() === 'song2' && !t.counted() && !t.failed(), t.detail());
});
test('skipped-load', async check => {
    // Theme media isn't the user's pick: it drops nothing of theirs, and theirs drops it.
    const under = await skips('f=skipped-load');
    await under.pickHeld('file', film1);
    await under.pick(songItem('theme1'), THEME_PLAY); await under.file('film1'); await until(() => under.now() === 'film1', 9000);
    check('skipped-load: a theme song played as a film loads drops nothing: the film plays, alone', under.now() === 'film1' && under.sounding() === 'film1' && under.startedItems() === 'film1' && under.counted() === 1 && !under.failed(), under.detail());
    // ...nor of a song over another, whose player playbackManager stops for the theme.
    const song = await skips('f=skipped-load');
    await overSong(song, 'head'); await song.pick(songItem('theme1'), THEME_PLAY); await until(() => song.now() === 'theme1', 9000); await followed();
    await song.head(); await until(() => song.now() === 'song2', 9000); await followed();
    check('skipped-load: a theme song played as a song loads over another: that song plays once it is there', song.sounding() === 'song2' && song.now() === 'song2' && !song.counted() && !song.failed(), song.detail());
    const over = await skips('f=skipped-load');
    await over.pickHeld('head', songItem('theme1'), THEME_PLAY);
    await over.pick(film1); await until(() => over.now() === 'film1', 9000); await over.head();
    check('skipped-load: a theme song still loading as a film is picked is dropped', over.sounding() === 'film1' && over.now() === 'film1' && over.counted() === 1, over.detail());
});
test('skipped-load', async check => {
    // Two plays over nothing, both as far as the server's PlaybackInfo: the first has started as the second reaches its
    // player. A film and its page's theme songs (two, as a series can have), either way round.
    const themes = [songItem('theme1'), Object.assign({}, THEME_PLAY, { items: [songItem('theme1'), songItem('theme2')] })];
    const run = async (fixes, first, second, opts) => {
        const t = await skips(fixes, opts);
        await t.pickHeld('info', ...first); await t.pickHeld('info', ...second);
        await t.info(); await until(() => t.now(), 9000); await followed();
        t.first = t.now();
        await t.info(); await until(() => t.now() === second[0].Id, 2000); await wait(1500);
        t.queue = t.pm.playlist.map(i => i.Id).join();
        t.heard = t.sounding(); t.shown = t.now(); t.order = t.pm.reports.filter(r => r.kind === 'start' || r.kind === 'stopped').map(r => `${r.kind} ${r.ItemId}`).join();
        t.before = `${t.detail()} queue ${t.queue} order ${t.order}`;
        await t.pm.stop(); await wait(1500);
        t.said = `${t.before} | after a Stop ${t.detail()}`;
        return t;
    };
    const stopped = t => !t.sounding() && !t.pm.getCurrentPlayer() && t.counted() === 1 && !t.failed();
    const alone = (t, a, b) => t.first === a && t.heard === b && t.shown === b && t.queue === b && t.order === `start ${a},stopped ${a},start ${b}` && stopped(t);
    const every = 'f=skipped-load,next-stop,next-twice,early-pause,loading-place,stream-stop,stream-early,stale-player,nowplaying-stop';
    const [on, all, off] = await Promise.all(['f=skipped-load', every, 'f='].map(f => run(f, themes, [film1])));
    check('skipped-load: a theme song started as a film is about to load is stopped, and Jellyfin told: the film plays alone, its queue kept, and a Stop ends it', alone(on, 'theme1', 'film1'), on.said);
    check('skipped-load: ...the same beside the other fixes of a loading item, none of them stepping in', alone(all, 'theme1', 'film1') && ['next-stop', 'stale-player', 'loading-place'].every(f => !appliedCount(all.w, f)), all.said);
    check('skipped-load: off: both sound, and a Stop ends the film alone (the bug)', off.heard.split(',').sort().join() === 'film1,theme1' && off.sounding() === 'theme1', off.said);
    const [song, film, video] = await Promise.all([run('f=skipped-load', [film1], [song1]), run('f=skipped-load', [song1], [film1]), run('f=skipped-load', themes, [filmItem('themevideo'), THEME_PLAY])]);
    check('skipped-load: a film of the user\'s started as a song picked before it is about to load plays on, as Jellyfin has it', /film1/.test(song.heard) && song.order === 'start film1,start song1' && !song.counted(), song.said);
    check('skipped-load: ...and a song, as a film picked after it is about to load', /song1/.test(film.heard) && film.order === 'start song1,start film1' && !film.counted(), film.said);
    check('skipped-load: a theme song started as a theme video is about to load: the same', alone(video, 'theme1', 'themevideo'), video.said);
    const [late, lateOff] = await Promise.all(['f=skipped-load', 'f='].map(f => run(f, [film1], themes)));
    check('skipped-load: a theme song reaching its player as a film plays never plays: a Stop is for the film', late.first === 'film1' && late.heard === 'film1' && late.shown === 'film1' && late.queue === 'film1' && late.startedItems() === 'film1' && stopped(late), late.said);
    check('skipped-load: off: the song sounds over the film, and a Stop ends the song alone (the bug)', lateOff.shown === 'theme1' && lateOff.sounding() === 'film1', lateOff.said);
    // The next page's theme plays after either.
    for (const t of [on, late]) { await t.pick(songItem('theme3'), THEME_PLAY); await until(() => t.now() === 'theme3', 9000); }
    check('skipped-load: ...and once the film is stopped, a page\'s theme song plays', on.sounding() === 'theme3' && late.sounding() === 'theme3', on.detail() + ' | ' + late.detail());
    // Another plugin's player, and a film in the Android app's own player.
    const other = await run('f=skipped-load', themes, [film1], { players: p => [p.audio, p.another('otherplayer', 'video')] });
    check('skipped-load: a film in another plugin\'s player: nothing is stopped', other.heard.split(',').length === 2 && !other.counted() && !other.failed(), other.said);
    const app = await run('f=skipped-load', themes, [film1], { app: true, players: p => [p.exo, p.audio, p.video] });
    check('skipped-load: Android app: a film handed to the app\'s player stops the theme song', app.first === 'theme1' && app.exo.played.join() === 'film1' && !app.heard && app.shown === null && app.order === 'start theme1,stopped theme1' && stopped(app), app.said);
    // The film picked again (or another) once the theme song has started: the first press's stream reaches its player
    // during the fade-out Jellyfin gives the song for the second.
    const again = await skips('f=skipped-load');
    await again.pickHeld('info', film1); await again.pick(...themes); await until(() => again.now() === 'theme1', 9000); await followed();
    again.pm.play({ items: [Object.assign({}, film2)], fullscreen: true }).catch(() => {});
    await wait(250); const fading = again.audio._isFadingOut === true; await again.info();
    await until(() => again.now() === 'film2', 9000); await followed();
    check('skipped-load: a film picked while the first press of one is still answered: the later pick plays, and Jellyfin hears the player\'s stops again', fading && again.now() === 'film2' && again.sounding() === 'film2' && again.audio._callbacks.stopped.length > 0 && !again.failed(), `${fading} ${again.detail()}`);
    // A theme song kept from playing in the player playbackManager still has as the current one, the theme song of the
    // page before having played there: the next pick isn't lost.
    const next = async fixes => {
        const t = await skips(fixes);
        await t.pickHeld('info', film1); await t.pick(...themes); await until(() => t.now() === 'theme1', 9000); await followed();
        await t.pickHeld('info', songItem('theme3'), THEME_PLAY); t.heldBack.file = true; t.media.defaultDuration = undefined; await t.info(); await t.info(); await wait(1000);
        await reloads(t);
        t.kept = t.audio.streamInfo && t.audio.streamInfo.resetSubtitleOffset !== false; // no reload's stream: early-pause takes one for an item in hand
        t.silent = t.kept && t.pm.getCurrentPlayer() === t.audio && !t.audio.isChangingStream && !t.loading().some(el => /theme3/.test(el.getAttribute('src'))); t.before = t.detail();
        t.heldBack.file = false; await t.pick(film2); await until(() => t.now() === 'film2', 9000); await followed();
        return t;
    };
    const kept = await next('f=skipped-load');
    check('skipped-load: a film picked after another page\'s theme song was kept from playing plays, that song not heard at a new quality or a seek before it', kept.silent && kept.now() === 'film2' && kept.sounding() === 'film2' && !kept.failed(), `${kept.silent} ${kept.before} | ${kept.detail()}`);
    // A film still loading over another, stopped by the next page's theme song: that song plays.
    const page = await skips('f=skipped-load');
    await page.pick(film2); await until(() => page.now() === 'film2', 9000); await followed();
    await page.pickHeld('file', film1); await page.pick(...themes); await until(() => page.sounding(), 9000); await followed();
    check('skipped-load: a theme song asked for as a film loads where another played stops it, and plays', page.sounding() === 'theme1' && page.now() === 'theme1' && !page.failed(), page.detail());
    // A theme song a Stop is fading out as the first of two films comes: Jellyfin hearing that stop once the film has
    // started would go on to the second. Then another theme song, over a third film: a cut fade-out leaves no trace.
    const fadingOut = async fixes => {
        const t = await skips(fixes);
        await t.pickHeld('info', ...themes); await t.pickHeld('info', film1, { items: [film1, film2] }); await t.info(); await until(() => t.now() === 'theme1', 9000); await followed();
        t.pm.stop(); await wait(250); await t.info(); await until(() => t.now() === 'film1', 9000); await wait(1000);
        return t;
    };
    const [ending, unrepaired] = await Promise.all([fadingOut('f=skipped-load,audio-fade'), fadingOut('f=skipped-load')]);
    check('skipped-load: a theme song fading out as the first of two films loads: that film plays on, and the audio player has its volume back', ending.sounding() === 'film1' && ending.startedItems() === 'theme1,film1' && ending.audio._mediaElement.volume === 1 && ending.counted() === 1 && !ending.failed(), `${ending.audio._mediaElement.volume} ${ending.detail()}`);
    check('skipped-load: ...and with audio-fade off, the audio player isn\'t left fading out, its time frozen', unrepaired.sounding() === 'film1' && unrepaired.audio._isFadingOut === false && unrepaired.counted() === 1, `${unrepaired.audio._isFadingOut} ${unrepaired.detail()}`);
    // The flag a cut fade-out leaves set in the audio player (audio-fade off) says nothing of the next theme song.
    const stale = await skips('f=skipped-load');
    await stale.pick(song1); await until(() => stale.now() === 'song1', 9000); await followed();
    stale.pm.stop(); await wait(250); await stale.pick(song2); await until(() => stale.now() === 'song2', 9000); await followed();
    const stuck = stale.audio._isFadingOut === true; stale.media.finish(stale.audio._mediaElement); await until(() => !stale.now(), 9000);
    await stale.pickHeld('info', ...themes); await stale.pickHeld('info', film1); await stale.info(); await until(() => stale.now() === 'theme1', 9000); await followed();
    await stale.info(); await until(() => stale.now() === 'film1', 9000); await wait(1000);
    check('skipped-load: ...and a theme song after a fade-out cut short stops as a film loads', stuck && stale.sounding() === 'film1' && stale.counted() === 1 && !stale.failed(), `${stuck} ${stale.detail()}`);
    // A theme song that has loaded again (another bitrate, or converted once its file failed) is one still.
    const reloaded = await skips('f=skipped-load');
    await reloaded.pickHeld('info', ...themes); await reloaded.pickHeld('info', film1); await reloaded.info(); await until(() => reloaded.now() === 'theme1', 9000); await followed();
    const firstUrl = reloaded.audio.streamInfo; reloaded.pm.setMaxStreamingBitrate({ enableAutomaticBitrateDetection: false, maxBitrate: 1000000 }, reloaded.audio);
    await until(() => reloaded.audio.streamInfo !== firstUrl && !reloaded.audio.isChangingStream, 9000); await wait(500);
    const loadedAgain = reloaded.audio.streamInfo !== firstUrl; await reloaded.info(); await until(() => reloaded.now() === 'film1', 9000); await followed();
    check('skipped-load: a theme song that has loaded again stops as a film loads', loadedAgain && reloaded.sounding() === 'film1' && reloaded.counted() === 1 && !reloaded.failed(), `${loadedAgain} ${reloaded.detail()}`);
    // A theme song changing its stream: left to Jellyfin, which ignores a stop then.
    const changing = await skips('f=skipped-load');
    await changing.pickHeld('info', ...themes); await changing.pickHeld('info', film1); await changing.info(); await until(() => changing.now() === 'theme1', 9000); await followed();
    changing.audio.isChangingStream = true; await changing.info(); await until(() => changing.now() === 'film1', 9000); await followed();
    check('skipped-load: a theme song changing its stream is left alone', !changing.counted() && !changing.failed() && /theme1/.test(changing.sounding()), changing.detail());
    // Stopped while it loads, a film can still start (here next-stop is off): no theme song plays beside it.
    const left = await skips('f=skipped-load');
    await left.pickHeld('file', film1); await left.pm.stop(); await wait(500);
    await left.pick(songItem('theme1'), THEME_PLAY); await wait(500);
    const silent = !left.sounding(); await left.file('film1'); await until(() => left.now() === 'film1', 9000); await followed();
    check('skipped-load: a theme song asked for after a Stop as a film loaded doesn\'t play beside the film that starts all the same', silent && left.sounding() === 'film1' && left.startedItems() === 'film1' && left.counted() === 1 && !left.failed(), left.detail());
    await left.pm.stop(); await wait(500); await left.pick(songItem('theme1'), THEME_PLAY); await until(() => left.now() === 'theme1', 9000);
    check('skipped-load: ...and plays once that film is stopped', left.sounding() === 'theme1', left.detail());
});
test('skipped-load', async check => {
    // A third pick while the second is fetched, the first one's HEAD answered meanwhile: the player gets a stream
    // back, or playbackManager couldn't stop it, and that pick would be lost. A new quality or a seek until then
    // doesn't play that stream.
    const t = await skips('f=skipped-load');
    await overSong(t, 'head');
    t.heldBack.info = true; await t.pick(film1); await t.head();
    await reloads(t); t.pm.queue({ items: [songItem('song4')] }); await wait(500); // added, not played instead: a player is current
    const quietly = t.startedItems() === 'song1' && !t.sounding() && t.now() === 'song2';
    t.heldBack.info = false; await t.pick(song3); await until(() => t.now() === 'song3', 9000);
    check('skipped-load: a third pick while the second is fetched isn\'t lost, and the skipped song was never heard or announced', quietly && t.sounding() === 'song3' && t.startedItems() === 'song1,song3' && !t.failed(), t.detail());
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
        const { play, destroy } = p.video;
        p.video.play = function () { play.apply(this, arguments); return new Promise(() => {}); };
        p.video.destroy = function () { destroyed++; return destroy.apply(this, arguments); };
        return [p.audio, p.video];
    } });
    await t.pick(film1);
    await t.pick(song2); await until(() => t.now() === 'song2', 9000); await followed();
    const once = destroyed;
    await t.pick(song3); await until(() => t.now() === 'song3', 9000);
    check('skipped-load: a film passed is torn down once', once === 1 && destroyed === 1 && t.sounding() === 'song3' && t.counted() === 1, `${once} ${destroyed} ${t.detail()}`);
});
test('skipped-load', async check => {
    // Left alone: a Live TV channel; a SyncPlay group; another plugin's player.
    const live = await skips('f=skipped-load', { live: true });
    await live.pickHeld('file', film1);
    await live.pick(song2); await live.file('film1');
    check('skipped-load: a channel still loading as a song is picked is left to Jellyfin (only a stop report closes its stream)', /film1/.test(live.sounding()) && !live.counted(), live.detail());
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
    // Its play tells nothing either: a song still loading as it takes a film, nothing playing, plays all the same.
    const beside = await skips('f=skipped-load', { players: p => [p.audio, p.another('otherplayer', 'video')] });
    await beside.pickHeld('file', song2);
    await beside.pick(film1); await beside.file('song2');
    check('skipped-load: ...and so is the song that loads as it takes a film', /song2/.test(beside.sounding()) && !beside.counted() && !beside.failed(), beside.detail());
    check('skipped-load: another plugin\'s player is left alone', !other.counted() && other.now() === 'song2' && !other.failed(), other.detail());
});
