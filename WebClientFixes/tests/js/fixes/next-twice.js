// ================================================================ next-twice (not reported)
'use strict';
const { appliedCount, checksOf, filmItem, modeOf, nextTwices, quiet, songItem, test, wait } = require('../shared');

// Next pressed n times while the first one's song loads, from the first of opts.items(t) (five songs if not given),
// then every load answered.
const nextsAtOnce = async (fixes, n, opts = {}) => {
    const t = await nextTwices(fixes, opts);
    await t.playing(opts.items ? opts.items(t) : t.songs(5));
    for (let i = 0; i < n; i++) { t.next(); await wait(20); }
    await t.settle();
    return t;
};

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
    check('next-twice: at the queue\'s end the Next owed finds nothing next, and nothing more is owed', last.place() === 1 && last.loads() === 'song1,song2' && appliedCount(last.w, 'next-twice') === 1 && quiet(last), last.detail());
});

test('next-twice', async check => {
    // Rule 4: each of these forgets the load and what is owed, so the Next after it reaches Jellyfin and nothing is
    // given to Jellyfin later.
    const forgets = {
        'playbackManager.play': t => { t.pm.play({ items: [songItem('other')] }); },
        'previousTrack': t => { t.pm.previousTrack(t.pm.getCurrentPlayer()); },
        'setCurrentPlaylistItem': t => { t.pm.setCurrentPlaylistItem(t.pm._playQueueManager.getPlaylist()[4].PlaylistItemId, t.pm.getCurrentPlayer()); },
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
    await ended.ends(); // Jellyfin's own nextTrack, the stream marked ended
    ended.next(); await ended.settle();
    check('next-twice: Jellyfin\'s own move at a song\'s end, and a Next in that gap, are left alone', left(ended), ended.detail());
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
    check('next-twice: with early-pause on, Next, Next, Pause ends paused on the first song after: the Next kept back is dropped', pauseLast.place() === 1 && pauseLast.audio.paused() && !appliedCount(pauseLast.w, 'next-twice') && quiet(pauseLast), pauseLast.detail());
});

test('next-twice', async check => {
    // Beside the fixes that follow the same calls, which see a Next kept back as they see it without next-twice.
    const all = await nextsAtOnce('f=next-stop,early-pause,stale-player,next-twice', 3);
    check('next-twice: with next-stop, early-pause and stale-player on: three Nexts end three songs on, nothing else stepping in or failing', all.place() === 3 && all.loads() === 'song1,song2,song3,song4' &&
        appliedCount(all.w, 'next-twice') === 2 && !appliedCount(all.w, 'next-stop') && !appliedCount(all.w, 'early-pause') && quiet(all), all.detail());
});
