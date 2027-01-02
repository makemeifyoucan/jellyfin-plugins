// ================================================================ next-twice (not reported)
'use strict';
const { appliedCount, checksOf, filmItem, modeOf, nextTwices, quiet, songItem, test, wait } = require('../shared');

// keys pressed 20 ms apart (N: Next, P: Previous) while a song loads, from the song at `from` of five, then every load
// answered.
const pressed = async (fixes, keys, from = 2, opts = {}) => {
    const t = await nextTwices(fixes, opts);
    await t.playing(opts.items ? opts.items(t) : t.songs(5), from);
    await t.press(keys);
    await t.settle();
    return t;
};

// Next pressed n times while the first one's song loads, from the first song.
const nextsAtOnce = (fixes, n, opts) => pressed(fixes, 'N'.repeat(n), 0, opts);

test('next-twice', async check => {
    const off = await nextsAtOnce('', 2);
    check('next-twice: off: two Nexts while the next song loads move on by one song only (the bug)', off.place() === 1 && off.reached() === 2 && off.starts.every(id => id === 'song1' || id === 'song2'), off.detail());
    const two = await nextsAtOnce('f=next-twice', 2);
    check('next-twice: two Nexts while the next song loads end two songs on, one load at a time', two.place() === 2 && two.loads() === 'song1,song2,song3' && two.starts.join() === 'song1,song2,song3' && two.reached() === 2 &&
        appliedCount(two.w, 'next-twice') === 1 && quiet(two), two.detail());
    check('next-twice: the song passed over is reported started and stopped, as a Next pressed by hand has it', two.startedItems() === 'song1,song2,song3' && two.stoppedItems() === 'song1,song2', two.startedItems() + ' / ' + two.stoppedItems());
    const three = await nextsAtOnce('f=next-twice', 3);
    check('next-twice: three Nexts end three songs on, what is owed going with each load', three.place() === 3 && three.loads() === 'song1,song2,song3,song4' && appliedCount(three.w, 'next-twice') === 2 && quiet(three), three.detail());
    const one = await nextsAtOnce('f=next-twice', 1);
    one.next(); await one.settle(); // and another, once the song has started
    check('next-twice: a Next alone, and one after its song has started, go to Jellyfin untouched', one.place() === 2 && one.reached() === 2 && one.loads() === 'song1,song2,song3' && !appliedCount(one.w, 'next-twice') && quiet(one), one.detail());
    const last = await nextsAtOnce('f=next-twice', 2, { items: t => t.songs(2) });
    check('next-twice: at the queue\'s end nothing is owed', last.place() === 1 && last.loads() === 'song1,song2' && last.reached() === 1 && !appliedCount(last.w, 'next-twice') && quiet(last), last.detail());
});

test('next-twice', async check => {
    // Rule 4: each of these forgets the load and what is owed, so the Next after it reaches Jellyfin and nothing is
    // given to Jellyfin later.
    const forgets = {
        'playbackManager.play': t => { t.pm.play({ items: [songItem('other')] }); },
        'stop': t => { t.pm.stop(t.pm.getCurrentPlayer()); },
        'playbackcancelled': t => { t.w.Events.trigger(t.pm, 'playbackcancelled'); },
        'playbackerror': t => { t.w.Events.trigger(t.pm, 'playbackerror', ['x']); },
        'a playbackstop naming no next item': t => { t.w.Events.trigger(t.pm, 'playbackstop', [{ player: t.audio, state: {}, nextItem: null }]); }
    };
    for (const [name, act] of Object.entries(forgets)) {
        const t = await nextTwices('f=next-twice');
        await t.playing(t.songs(5));
        t.next(); await wait(20); t.next(); await wait(20);
        const kept = t.reached() === 1;
        act(t); await wait(20);
        t.next(); await wait(20);
        const passed = t.reached() === 2;
        await t.settle();
        check('next-twice: ' + name + ' forgets the load and the Next kept back', kept && passed && !appliedCount(t.w, 'next-twice') && quiet(t), t.detail());
    }
    const named = await nextTwices('f=next-twice');
    await named.playing(named.songs(5));
    named.next(); await wait(20); named.next();
    named.w.Events.trigger(named.pm, 'playbackstop', [{ player: named.audio, state: {}, nextItem: songItem('song2') }]);
    await named.settle();
    check('next-twice: a playbackstop naming the next item (Jellyfin stopping the song for it) forgets nothing', named.place() === 2 && appliedCount(named.w, 'next-twice') === 1, named.detail());
    const paused = await nextTwices('f=next-twice');
    await paused.playing(paused.songs(5));
    paused.next(); await wait(20); paused.next();
    paused.audio.paused = () => true; // a Pause carried out as the song started
    await paused.settle();
    check('next-twice: a song that starts paused keeps its place: the Next kept back is dropped', paused.place() === 1 && paused.loads() === 'song1,song2' && !appliedCount(paused.w, 'next-twice') && quiet(paused), paused.detail());
    const old = await nextTwices('f=next-twice');
    await old.playing(old.songs(5));
    old.next(); await wait(29000); old.next();
    const keptAt29 = old.reached() === 1;
    await wait(1500); old.next();
    check('next-twice: a load 30 s old is over: a Next then goes to Jellyfin', keptAt29 && old.reached() === 2, old.detail());
});

test('next-twice', async check => {
    // Left to Jellyfin: every Next reaches it, and nothing is given to it later.
    const left = t => t.reached() === 2 && !appliedCount(t.w, 'next-twice') && quiet(t);
    const ended = await nextTwices('f=next-twice');
    await ended.playing(ended.songs(5));
    await ended.ends(); await ended.settle();
    await ended.ends(); await ended.settle();
    check('next-twice: Jellyfin\'s own move at a song\'s end is left alone', left(ended) && ended.place() === 2, ended.detail());
    const films = await nextsAtOnce('f=next-twice', 2, { items: t => t.films(4) });
    check('next-twice: videos are left alone', left(films), films.detail());
    const film = await nextsAtOnce('f=next-twice', 2, { items: () => [songItem('song1'), filmItem('film2'), songItem('song3')] });
    check('next-twice: a song with a video next is left alone', left(film), film.detail());
    const group = await nextsAtOnce('f=next-twice', 2, { syncPlay: true });
    check('next-twice: a SyncPlay group is left alone', left(group), group.detail());
    const other = await nextsAtOnce('f=next-twice', 2, { other: true });
    check('next-twice: another plugin\'s player is left alone', left(other), other.detail());
    const repeat = await nextTwices('f=next-twice');
    await repeat.playing(repeat.songs(5));
    repeat.pm.setRepeatMode('RepeatOne');
    repeat.next(); await wait(20); repeat.next(); await repeat.settle();
    check('next-twice: Repeat One, the next entry being the one playing, is left alone', left(repeat), repeat.detail());
});

test('next-twice', async check => {
    const checking = await nextsAtOnce('c=next-twice', 2);
    check('next-twice: checking: the queue\'s next entry still the one loading is the bug, repaired', checksOf(checking) === 'next-twice:bug' && checking.place() === 2 && appliedCount(checking.w, 'next-twice') === 1, checking.detail());
    const single = await nextsAtOnce('c=next-twice', 1);
    check('next-twice: checking: a Next alone tells nothing', checksOf(single) === '' && single.place() === 1, single.detail());
    const moved = await nextsAtOnce('c=next-twice', 2, { moves: true });
    check('next-twice: checking: a Jellyfin that moves the queue\'s place at the press is a clean pass, both Nexts its own', checksOf(moved) === 'next-twice:clean' && moved.reached() === 2 && !appliedCount(moved.w, 'next-twice') && quiet(moved), moved.detail());
    const fixedOn = await nextsAtOnce('f=next-twice', 2, { moves: true });
    check('next-twice: on: that Jellyfin is left to itself, nothing told', checksOf(fixedOn) === '' && fixedOn.reached() === 2 && !appliedCount(fixedOn.w, 'next-twice'), fixedOn.detail());
    const watching = await nextsAtOnce('w=next-twice', 1);
    check('next-twice: watching: a Next alone is Jellyfin\'s, nothing told', checksOf(watching) === '' && watching.reached() === 1 && modeOf(watching.w, 'next-twice') === 'watch', watching.detail());
    const back = await nextsAtOnce('w=next-twice', 2);
    check('next-twice: watching: the bug showing brings the fix back on, and that Next is carried out', checksOf(back) === 'next-twice:bug' && modeOf(back.w, 'next-twice') === 'fix' && back.place() === 2 && appliedCount(back.w, 'next-twice') === 1, back.detail());
    const watchMoved = await nextsAtOnce('w=next-twice', 2, { moves: true });
    check('next-twice: watching: a Jellyfin that moves the place tells nothing and stays off', checksOf(watchMoved) === '' && modeOf(watchMoved.w, 'next-twice') === 'watch' && watchMoved.reached() === 2, watchMoved.detail());
});

test('next-twice', async check => {
    // Round 1 of the review. A play that fails is announced as a start all the same (playbackmanager.js v12.4
    // 2774-2777), its error handled 100 ms later: nothing owed is carried out into that.
    const failing = await nextTwices('f=next-twice', { errorDelay: 100 });
    await failing.playing(failing.songs(5));
    failing.next(); await wait(20); failing.next();
    failing.media.playRejects = 'NotSupportedError';
    await failing.settle(); await wait(500);
    check('next-twice: a song whose play fails gets no Next carried out into Jellyfin\'s handling of the failure', failing.reached() === 1 && !appliedCount(failing.w, 'next-twice') && failing.loads().indexOf('song3') < 0 && quiet(failing), failing.detail());
    // Rounds 1 to 3: a key held down. jellyfin-web calls nextTrack at every repeated keydown of a Next key
    // (keyboardNavigation.js v12.4 248-249), and the browser clicks a focused Next button at each repeat of Enter
    // (seen in Chromium: project files wcf/next-twice/build/held-key.js). Whatever the calls come from, two are
    // owed at most, so playback goes on by two songs at most after the release; and no key changes what the fix does.
    const many = await nextsAtOnce('f=next-twice', 7, { items: t => t.songs(8) });
    check('next-twice: seven Nexts while a song loads owe two at most: three songs on, the rest not passed on', many.place() === 3 && many.reached() === 3 && appliedCount(many.w, 'next-twice') === 2 && quiet(many), many.detail());
    const keys = await nextTwices('f=next-twice');
    await keys.playing(keys.songs(8));
    keys.doc.dispatchEvent(new keys.w.KeyboardEvent('keydown', { key: 'Control', repeat: true })); // a key held, its release never seen
    keys.next(); await wait(20); keys.next(); await wait(20); keys.next();
    await keys.settle();
    check('next-twice: a key held down elsewhere changes nothing: three Nexts end three songs on', keys.place() === 3 && appliedCount(keys.w, 'next-twice') === 2 && quiet(keys), keys.detail());
    // Beside early-pause: a Next kept back is an ask to play for it too, as it is without next-twice.
    const order = await nextTwices('f=early-pause,next-twice');
    await order.playing(order.songs(5));
    order.next(); await wait(20); order.pm.pause(); await wait(20); order.next();
    await order.settle();
    check('next-twice: with early-pause on, Next, Pause, Next ends two songs on and playing: the last press was a Next', order.place() === 2 && !order.audio.paused() && appliedCount(order.w, 'next-twice') === 1 && quiet(order), order.detail());
    const pauseLast = await nextTwices('f=early-pause,next-twice');
    await pauseLast.playing(pauseLast.songs(5));
    pauseLast.next(); await wait(20); pauseLast.next(); await wait(20); pauseLast.pm.pause();
    await pauseLast.settle();
    check('next-twice: with early-pause on, Next, Next, Pause ends paused two songs on', pauseLast.place() === 2 && pauseLast.audio.paused() && appliedCount(pauseLast.w, 'next-twice') === 1 && appliedCount(pauseLast.w, 'early-pause') === 2 && quiet(pauseLast), pauseLast.detail());
});

test('next-twice', async check => {
    // Beside the fixes that follow the same calls, which see a Next kept back as they see it without next-twice.
    const all = await nextsAtOnce('f=next-stop,early-pause,stale-player,next-twice', 3);
    check('next-twice: with next-stop, early-pause and stale-player on: three Nexts end three songs on, nothing else stepping in or failing', all.place() === 3 && all.loads() === 'song1,song2,song3,song4' &&
        appliedCount(all.w, 'next-twice') === 2 && !appliedCount(all.w, 'next-stop') && !appliedCount(all.w, 'early-pause') && quiet(all), all.detail());
});

test('next-twice', async check => {
    // Previous, which counts from the same place (playbackmanager.js v12.4 3241).
    const off = await pressed('', 'PP');
    check('next-twice: off: two Previouses while the song before loads go back by one song only (the bug)', off.place() === 1 && off.reached() === 2, off.detail());
    const two = await pressed('f=next-twice', 'PP');
    check('next-twice: two Previouses go back two songs, one load at a time', two.place() === 0 && two.loads() === 'song3,song2,song1' && two.starts.join() === 'song3,song2,song1' && appliedCount(two.w, 'next-twice') === 1 && quiet(two), two.detail());
    const three = await pressed('f=next-twice', 'PPP', 4);
    check('next-twice: three go back three', three.place() === 1 && three.loads() === 'song5,song4,song3,song2' && appliedCount(three.w, 'next-twice') === 2 && quiet(three), three.detail());
    const one = await pressed('f=next-twice', 'P');
    check('next-twice: a Previous alone goes to Jellyfin untouched', one.place() === 1 && one.reached() === 1 && !appliedCount(one.w, 'next-twice') && quiet(one), one.detail());
    const first = await pressed('f=next-twice', 'PPP', 1);
    check('next-twice: at the queue\'s start no more is owed', first.place() === 0 && first.reached() === 1 && !appliedCount(first.w, 'next-twice') && quiet(first), first.detail());
    const turned = await pressed('f=next-twice', 'PPPN', 1);
    check('next-twice: ...and a Next after it counts from there', turned.place() === 1 && turned.loads() === 'song2,song1,song2' && quiet(turned), turned.detail());
    const many = await pressed('f=next-twice', 'PPPPPP', 7, { items: t => t.songs(8) });
    check('next-twice: six Previouses owe two at most', many.place() === 4 && many.reached() === 3 && quiet(many), many.detail());
    for (const [keys, from, place, loads] of [['NP', 2, 2, 'song3,song4,song3'], ['PN', 2, 2, 'song3,song2,song3'], ['NPN', 2, 3, 'song3,song4'], ['NPP', 2, 1, 'song3,song4,song3,song2']]) {
        const t = await pressed('f=next-twice', keys, from);
        check('next-twice: ' + keys + ' ends where the presses add up to', t.place() === place && t.loads() === loads && quiet(t), t.detail());
    }
    const offTurn = await pressed('', 'NP');
    check('next-twice: off: Next then Previous ends a song before the one that played (the bug)', offTurn.place() !== 2, offTurn.detail());
    const round = await nextTwices('f=next-twice');
    await round.playing(round.songs(3), 2);
    round.pm.setRepeatMode('RepeatAll');
    round.next(); await wait(20); round.next(); await round.settle();
    check('next-twice: with Repeat All, two Nexts from the last song end on the second', round.place() === 1 && round.loads() === 'song3,song1,song2' && quiet(round), round.detail());
    const films = await pressed('f=next-twice', 'PP', 2, { items: t => t.films(4) });
    const group = await pressed('f=next-twice', 'PP', 2, { syncPlay: true }), other = await pressed('f=next-twice', 'PP', 2, { other: true });
    check('next-twice: Previous: videos, a SyncPlay group and another plugin\'s player are left alone', [films, group, other].every(t => t.reached() === 2 && !appliedCount(t.w, 'next-twice') && quiet(t)), films.detail());
    const checking = await pressed('c=next-twice', 'PP'), moved = await pressed('c=next-twice', 'PP', 3, { moves: true }), back = await pressed('w=next-twice', 'PP');
    check('next-twice: Previous tells a check what a Next does', checksOf(checking) === 'next-twice:bug' && checking.place() === 0 && checksOf(moved) === 'next-twice:clean' && moved.reached() === 2, checking.detail() + ' / ' + moved.detail());
    check('next-twice: ...and brings the fix back on, watching', modeOf(back.w, 'next-twice') === 'fix' && back.place() === 0, back.detail());
    const gone = await nextTwices('f=next-twice');
    await gone.playing(gone.songs(5), 2);
    gone.next(); await wait(20);
    gone.pm._playQueueManager.removeFromPlaylist([gone.pm._playQueueManager.getPlaylist()[3].PlaylistItemId]);
    gone.next(); await wait(20);
    check('next-twice: the song that loads taken out of the queue: a Next goes to Jellyfin', gone.reached() === 2 && quiet(gone), gone.detail());
});

test('next-twice', async check => {
    // The silence after a song that ended by itself, Jellyfin's own nextTrack coming (3599) or its song loading. Each
    // with the fixes that number plays too, and without.
    for (const fixes of ['f=next-twice', 'f=next-stop,skipped-load,next-twice']) {
        const loading = async (keys, from = 1) => {
            const t = await nextTwices(fixes);
            await t.playing(t.songs(5), from);
            await t.ends();
            await t.press(keys);
            await t.settle();
            return t;
        };
        const one = await loading('N');
        check('next-twice: ' + fixes + ': a Next as the song after an ended one loads asks for that song: one load', one.place() === 2 && one.loads() === 'song2,song3' && one.reached() === 1 && appliedCount(one.w, 'next-twice') === 1 && quiet(one), one.detail());
        const key = await loading('n');
        check('next-twice: ' + fixes + ': ...a key\'s too, which names no player', key.place() === 2 && key.loads() === 'song2,song3' && quiet(key), key.detail());
        const two = await loading('NN');
        check('next-twice: ' + fixes + ': two end two songs after the one that ended', two.place() === 3 && two.loads() === 'song2,song3,song4' && quiet(two), two.detail());
        const turn = await loading('NP');
        check('next-twice: ' + fixes + ': Next then Previous is back at the one that ended', turn.place() === 1 && turn.loads() === 'song2,song3,song2' && quiet(turn), turn.detail());
        const sooner = await nextTwices(fixes);
        await sooner.playing(sooner.songs(5), 1);
        await sooner.finishes(); sooner.next(); await wait(20); await sooner.goesOn(); await sooner.settle();
        check('next-twice: ' + fixes + ': a Next before Jellyfin\'s own has come is the one that loads', sooner.place() === 2 && sooner.loads() === 'song2,song3' && sooner.reached() === 1 && quiet(sooner), sooner.detail());
        if (/skipped/.test(fixes)) {
            // The user's answer so late that the song pressed for plays by then: Jellyfin's own Next is no load (skipped-load).
            const overdue = await nextTwices(fixes);
            await overdue.playing(overdue.songs(5), 1);
            await overdue.finishes(); overdue.next(); await overdue.settle(); await overdue.goesOn(); await overdue.settle();
            const plays = overdue.place();
            overdue.next(); await overdue.settle();
            check('next-twice: ' + fixes + ': Jellyfin\'s own once the song pressed for plays: the next Next goes on from that song', plays === 2 && overdue.place() === 3 && quiet(overdue), plays + ' ' + overdue.detail());
            await overdue.ends(); await overdue.settle();
            check('next-twice: ' + fixes + ': ...and the queue by itself', overdue.place() === 4 && quiet(overdue), overdue.detail());
        }
        const ending = await nextTwices(fixes);
        await ending.playing(ending.songs(5), 1);
        ending.pm.hold('precheck'); // the connection test, before Jellyfin stops the song for the one asked for
        ending.next(); await wait(20); await ending.ends();
        ending.pm.unhold('precheck');
        while (ending.pm.held('precheck')) { ending.pm.release('precheck'); await wait(20); }
        await ending.settle();
        check('next-twice: ' + fixes + ': a song ending while a pressed Next\'s loads: one song on', ending.place() === 2 && ending.loads() === 'song2,song3' && quiet(ending), ending.detail());
        const later = await loading('N');
        await later.ends(); await later.settle();
        check('next-twice: ' + fixes + ': ...and the queue goes on by itself after it', later.place() === 3 && later.loads() === 'song2,song3,song4' && quiet(later), later.detail());
    }
    const off = await nextTwices('');
    await off.playing(off.songs(5), 1);
    await off.ends(); off.next(); await wait(20); off.next(); await off.settle();
    check('next-twice: off: two Nexts there end one song on (the bug)', off.place() === 2 && off.reached() === 3, off.detail());
    const back = await nextTwices('f=next-stop,skipped-load,next-twice');
    await back.playing(back.songs(5), 2);
    await back.ends(); back.previous(); await back.settle();
    check('next-twice: a Previous there goes to Jellyfin, in place of its own Next', back.place() === 1 && back.starts.join() === 'song3,song2' && quiet(back), back.detail());
    for (const [keys, place] of [['PP', 0], ['pp', 0], ['PN', 2], ['pn', 2], ['PPN', 1]]) {
        const t = await nextTwices('f=next-stop,skipped-load,next-twice');
        await t.playing(t.songs(5), 2);
        await t.ends();
        await t.press(keys);
        await t.settle();
        check('next-twice: ' + keys + ' there: every press counts', t.place() === place && quiet(t), t.detail());
    }
    for (const [late, fixes] of [[true, 'f=next-stop,skipped-load,next-twice,early-pause'], [false, 'f=next-stop,skipped-load,next-twice,early-pause'], [true, 'f=next-twice,early-pause']]) {
        const paused = await nextTwices(fixes);
        await paused.playing(paused.songs(5), 1);
        await paused.finishes(); paused.next(); await wait(20);
        if (!late) { await paused.goesOn(); }
        paused.pm.pause(); await wait(20);
        if (late) { await paused.goesOn(); }
        await paused.settle();
        check('next-twice: ' + fixes + ': Next there, then Pause, ' + (late ? 'before' : 'after') + ' Jellyfin\'s own Next: the song comes paused', paused.place() === 2 && paused.audio.paused() && quiet(paused), paused.audio.paused() + ' ' + paused.detail());
    }
    const stop = await nextTwices('f=next-stop,skipped-load,next-twice');
    await stop.playing(stop.songs(5), 1);
    await stop.ends(); stop.next(); await wait(20); stop.pm.stop(); await stop.settle();
    check('next-twice: a Stop after a Next there stops: nothing plays', stop.starts.length === 1 && !stop.audio._currentSrc && quiet(stop), stop.detail());
});

test('next-twice', async check => {
    // A song picked in the queue, then presses while it loads: they count from it.
    for (const fixes of ['', 'f=next-twice', 'f=next-stop,skipped-load,next-twice']) {
        const picked = async (keys, n = 4, opts = {}) => {
            const t = await nextTwices(fixes);
            await t.playing(t.songs(6), 1);
            if (opts.after) { await t.press('NN'); }
            t.tap(n);
            await wait(20);
            await t.press(keys);
            await t.settle();
            return t;
        };
        const next = await picked('N');
        if (!fixes) {
            check('next-twice: off: Next as a song picked in the queue loads goes on from the song before (the bug)', next.place() !== 5, next.detail());
            continue;
        }
        check('next-twice: ' + fixes + ': Next as a song picked in the queue loads goes on from that one', next.place() === 5 && quiet(next), next.detail());
        const gone = await nextTwices(fixes); // the song that loads taken out of the queue: Jellyfin would go on from its start
        await gone.playing(gone.songs(5), 2);
        gone.next(); await wait(20); gone.next();
        gone.pm.removeFromPlaylist([gone.pm._playQueueManager.getPlaylist()[3].PlaylistItemId]);
        await gone.settle();
        check('next-twice: ' + fixes + ': two Nexts, and the song that loads taken out of the queue: it plays, and nothing after it', gone.starts.join() === 'song3,song4' && quiet(gone), gone.detail());
        const wraps = await nextTwices(fixes); // ...the queue's last, with Repeat All: its first is what was asked for
        await wraps.playing(wraps.songs(3), 1);
        wraps.pm.setRepeatMode('RepeatAll');
        wraps.next(); await wait(20); wraps.next();
        wraps.pm.removeFromPlaylist([wraps.pm._playQueueManager.getPlaylist()[2].PlaylistItemId]);
        await wraps.settle();
        check('next-twice: ' + fixes + ': ...the last one, with Repeat All: on to the first', wraps.starts.join() === 'song2,song3,song1' && quiet(wraps), wraps.detail());
        const film = await nextTwices(fixes); // picked while a film plays
        await film.playing(film.films(1).concat(film.songs(5)), 0);
        film.tap(3); await wait(20); film.next(); await film.settle();
        check('next-twice: ' + fixes + ': ...over a film too', film.place() === 4 && quiet(film), film.detail());
        const back = await picked('PP'), none = await picked(''), after = await picked('P', 4, { after: true });
        check('next-twice: ' + fixes + ': ...two Previouses back from it', back.place() === 2 && quiet(back), back.detail());
        check('next-twice: ' + fixes + ': ...with no press it is what plays', none.place() === 4 && none.loads() === 'song2,song5' && quiet(none), none.detail());
        if (/skipped/.test(fixes)) {
            check('next-twice: ' + fixes + ': ...picked while a pressed one\'s loads too, and what was owed is forgotten', after.place() === 3 && quiet(after), after.detail());
        }
    }
});

test('next-twice', async check => {
    // A book in the queue, which another plugin's player takes: picked, or gone on to by Next, it is no load of the fix's.
    for (const how of ['pick', 'next']) {
        const t = await nextTwices('f=next-stop,skipped-load,next-twice', { book: true });
        await t.playing([songItem('song1'), Object.assign(songItem('book1'), { Type: 'AudioBook' }), songItem('song3')], 0);
        if (how === 'next') { t.next(); } else { t.tap(1); }
        await wait(20);
        const before = t.reached();
        t.next(); await wait(20);
        check('next-twice: Next as a book for another plugin\'s player loads (' + how + ') goes to Jellyfin', t.reached() === before + 1 && !appliedCount(t.w, 'next-twice') && quiet(t), t.detail());
        await t.settle();
    }
});

test('next-twice', async check => {
    // Rule 6: the now-playing bar's Previous as jellyfin-web has it (nowPlayingBar.js v12.4 181-209), and n quick clicks
    // as a browser sends them: detail counts them, and a dblclick follows the second alone (Chromium, seen live).
    const bar = async (fixes, from, at = 0, opts = {}) => {
        const t = await nextTwices(fixes, opts), { pm, w } = t;
        t.seeks = 0;
        pm.seekPercent = () => { t.seeks++; };
        pm.currentTime = () => at;
        w.document.body.insertAdjacentHTML('beforeend', '<div class="nowPlayingBar"><button class="previousTrackButton"><span></span></button></div>');
        const button = w.document.querySelector('.previousTrackButton'), player = () => pm.getCurrentPlayer();
        button.addEventListener('click', e => {
            if (pm.isPlayingAudio(player())) {
                if (e.detail > 1) { return; }
                if (pm.currentTime(player()) >= 5000 || pm.getCurrentPlaylistIndex(player()) <= 0) { pm.seekPercent(0, player()); return; }
            }
            pm.previousTrack(player());
        });
        button.addEventListener('dblclick', () => pm.previousTrack(player()));
        t.click = detail => {
            const send = type => button.firstChild.dispatchEvent(new w.MouseEvent(type, { bubbles: true, detail }));
            send('click');
            if (detail === 2) { send('dblclick'); }
        };
        await t.playing(t.songs(8), from);
        return t;
    };
    const clicks = async (fixes, n, from, at, between = () => wait(20)) => {
        const t = await bar(fixes, from, at);
        for (let i = 1; i <= n; i++) { t.click(i); await between(t); }
        await t.settle();
        return t;
    };
    const off = await clicks('', 4, 6, 0, t => t.settle());
    check('next-twice: off: four quick clicks on Previous, each song starting before the next, go back two songs (the bug)', off.place() === 4, off.detail());
    const started = await clicks('f=next-twice', 4, 6, 0, t => t.settle());
    check('next-twice: four quick clicks, each song starting before the next: four songs back', started.place() === 2 && quiet(started), started.detail());
    for (const [n, place] of [[1, 5], [2, 4], [3, 3]]) {
        const t = await clicks('f=next-twice', n, 6);
        check('next-twice: ' + n + ' quick clicks while the first\'s song loads: ' + n + ' back', t.place() === place && quiet(t), t.detail());
    }
    const late = await clicks('f=next-twice', 3, 6, 9000);
    check('next-twice: 9 s into a song, the first click is its start, as Jellyfin has it, and two more go back two', late.seeks === 1 && late.place() === 4 && quiet(late), late.seeks + ' ' + late.detail());
    const slow = await bar('f=next-twice', 6, 0);
    slow.click(1); await wait(600); slow.pm.currentTime = () => 6000; slow.click(1); await slow.settle();
    check('next-twice: a click once the song before is 5 s in, the one asked for still loading, goes back too', slow.place() === 4 && !slow.seeks && quiet(slow), slow.seeks + ' ' + slow.detail());
    const emptied = await bar('f=next-twice', 6, 0);
    emptied.click(1); await wait(20); emptied.pm.isPlayingAudio = () => false; emptied.click(2); await emptied.settle(); // the player holds nothing by now
    check('next-twice: the second of two clicks, the player already emptied, counts once', emptied.place() === 4 && quiet(emptied), emptied.detail());
    const own = await bar('f=next-stop,skipped-load,next-twice', 2);
    await own.ends(); own.click(1); await own.settle();
    check('next-twice: a click as Jellyfin\'s own next song loads goes to the song before the one that ended', own.place() === 1 && own.starts.join() === 'song3,song2' && quiet(own), own.detail());
    const other = await bar('f=next-twice', 6, 0, { other: true });
    other.click(1); await other.settle(); other.click(2); await other.settle(); other.click(3); await other.settle();
    check('next-twice: clicks for another plugin\'s player are left to the button', other.place() === 4 && quiet(other), other.detail());
    const watch = await clicks('w=next-twice', 3, 6, 0, t => t.settle());
    check('next-twice: watching: the button as Jellyfin has it', watch.place() === 4 && modeOf(watch.w, 'next-twice') === 'watch', watch.detail());
});
