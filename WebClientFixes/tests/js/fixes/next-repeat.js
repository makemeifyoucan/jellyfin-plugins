// ================================================================ next-repeat (#7246)
'use strict';
const { appliedCount, nextTwices, quiet, test, wait } = require('../shared');

// nextTwices' pages, from the first song with Repeat One on (opts.at: from that song, from 0; opts.mode: another mode).
const repeating = async (fixes, opts = {}) => {
    const t = await nextTwices(fixes, opts), items = opts.items ? opts.items(t) : t.songs(4);
    await t.playing(items);
    for (let i = 0; i < (opts.at || 0); i++) { t.next(); await t.settle(); }
    t.pm.setRepeatMode(opts.mode || 'RepeatOne');
    t.info = t.detail;
    t.detail = () => t.info() + '; repeat ' + t.pm.getRepeatMode() + '; next-repeat ' + appliedCount(t.w, 'next-repeat');
    return t;
};
const wentOn = (t, place, count) => t.place() === place && t.pm.getRepeatMode() === 'RepeatOne' && appliedCount(t.w, 'next-repeat') === count && quiet(t);

test('next-repeat', async check => {
    const off = await repeating('');
    off.next(); await off.settle();
    check('next-repeat: off: Next with Repeat One on starts the same song again (the bug)', off.place() === 0 && off.loads() === 'song1,song1', off.detail());
    const on = await repeating('f=next-repeat');
    const own = Object.prototype.hasOwnProperty.call(on.pm._playQueueManager, 'getNextItemInfo'), info = on.pm._playQueueManager.getNextItemInfo;
    on.next();
    check('next-repeat: the queue answers as before once Next has been called', on.pm._playQueueManager.getNextItemInfo === info && Object.prototype.hasOwnProperty.call(on.pm._playQueueManager, 'getNextItemInfo') === own && on.pm._playQueueManager.getNextItemInfo().index === 0, on.detail());
    await on.settle();
    check('next-repeat: Next goes on to the next song, Repeat One kept', wentOn(on, 1, 1) && on.loads() === 'song1,song2', on.detail());
    await on.ends(); await on.settle();
    check('next-repeat: that song, ending by itself, is repeated', wentOn(on, 1, 1) && on.loads() === 'song1,song2,song2', on.detail());
    on.pm.nextTrack(); await on.settle(); // a key's Next names no player (inputManager.js 126)
    check('next-repeat: ...and a Next naming no player goes on from there', wentOn(on, 2, 2), on.detail());
    const films = await repeating('f=next-repeat', { items: t => t.films(3) });
    films.next(); await films.settle();
    check('next-repeat: videos too', wentOn(films, 1, 1) && films.loads() === 'film1,film2', films.detail());
});

test('next-repeat', async check => {
    // Left to Jellyfin: the queue asked as it is.
    const left = (t, place) => t.place() === place && !appliedCount(t.w, 'next-repeat') && quiet(t);
    const last = await repeating('f=next-repeat', { at: 3 });
    last.next(); await last.settle();
    check('next-repeat: on the queue\'s last song Next starts it again', left(last, 3) && last.loads() === 'song1,song2,song3,song4,song4', last.detail());
    const all = await repeating('f=next-repeat', { at: 3, mode: 'RepeatAll' });
    all.next(); await all.settle();
    check('next-repeat: Repeat all is Jellyfin\'s: from the last song to the first', left(all, 0), all.detail());
    const group = await repeating('f=next-repeat', { syncPlay: true });
    group.next(); await group.settle();
    check('next-repeat: a SyncPlay group is left alone', left(group, 0), group.detail());
    const other = await repeating('f=next-repeat', { other: true });
    other.next(); await other.settle();
    check('next-repeat: another plugin\'s player is left alone', left(other, 0), other.detail());
    // A trailer from the web (playTrailers, playbackmanager.js v12.4 4040-4048): with no Id, its end isn't marked
    // (3563-3569), so Jellyfin's own nextTrack then looks like a user's. The fake plays no such item and marks by its
    // server: the one playing loses both.
    const online = await repeating('f=next-repeat');
    online.audio.streamInfo.item = Object.assign({}, online.audio.streamInfo.item, { Id: undefined, ServerId: undefined });
    await online.ends(); await online.settle();
    check('next-repeat: an online trailer (no Id) ending by itself is repeated', left(online, 0) && online.starts.join() === 'song1,song1', online.detail());
    const idle = await nextTwices('f=next-repeat');
    idle.pm.nextTrack();
    check('next-repeat: a Next with nothing playing is left alone', !appliedCount(idle.w, 'next-repeat') && quiet(idle), idle.detail());
});

test('next-repeat', async check => {
    // Beside the fixes that step into nextTrack too.
    const two = await repeating('f=next-twice,next-repeat');
    two.next(); await wait(20); two.next(); await two.settle();
    check('next-repeat: with next-twice on, two quick Nexts end two songs on', two.place() === 2 && two.loads() === 'song1,song2,song3' && two.pm.getRepeatMode() === 'RepeatOne' && appliedCount(two.w, 'next-twice') === 1 && quiet(two), two.detail());
    for (const [keys, at, place] of [['N', 1, 2], ['NN', 1, 3], ['n', 1, 2], ['PP', 2, 0], ['NP', 1, 1]]) { // the song ends, and is on its way again
        const again = await repeating('f=next-stop,skipped-load,next-twice,next-repeat', { at });
        await again.ends(); await again.press(keys); await again.settle();
        check('next-repeat: with next-twice on, ' + keys + ' as the song that ended loads again: each press counts', again.place() === place && quiet(again), again.detail());
    }
    const together = 'f=next-stop,early-pause,stale-player,skipped-load,next-twice,next-repeat';
    const stop = await repeating(together);
    stop.next(); await wait(20); stop.pm.stop(); await stop.settle();
    check('next-repeat: with the other fixes on, Next then Stop stops', !stop.pm.getCurrentPlayer() && quiet(stop), stop.detail());
    const pause = await repeating(together);
    pause.next(); await wait(20); pause.pm.pause(); await pause.settle();
    check('next-repeat: ...Next then Pause ends paused on the next song', wentOn(pause, 1, 1) && pause.audio.paused(), pause.detail());
});
