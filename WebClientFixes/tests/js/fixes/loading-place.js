// ================================================================ loading-place (not reported)
'use strict';
const {
    appliedCount, checksOf, filmItem, firstStop, followed, songItem, streamStops, test, until
} = require('../shared');

// A 10-minute item with a saved place at 5:00, opened there over another one that plays (Jellyfin's bug: over nothing,
// no player is current to report a stop), its file still loading (firstStop's slow). opts.song: two songs, else two
// films. opts.start, opts.saved: the place asked for, the saved one. opts.made, opts.updateVideoUrl: as
// jellyfinPlayback's.
// opts.twice: the second item pressed again (resumedAgain) while the server is asked for its first press's stream.
// opts.parts(t): the players changed before anything plays. stopped(): the positions of the second item's stop
// reports. fails(): its file, and each of Jellyfin's retries, failing to load.
const FIVE_MINUTES = 3000000000;
async function loadingAt(fixes, opts = {}) {
    const t = await firstStop(fixes, { slow: true, made: opts.made, updateVideoUrl: opts.updateVideoUrl }), start = 'start' in opts ? opts.start : FIVE_MINUTES;
    const item = id => Object.assign((opts.song ? songItem : filmItem)(id), { RunTimeTicks: 2 * FIVE_MINUTES, UserData: { PlaybackPositionTicks: opts.saved === undefined ? FIVE_MINUTES : opts.saved } });
    if (opts.parts) { opts.parts(t); }
    await t.pick(item('first')); await t.fetched(); await t.arrive();
    await until(() => t.startedItems() === 'first', 30000);
    t.loads = async () => { await t.fetched(); await until(() => t.loading().length > 0, 30000); }; // the server's answer, then the file asked for
    // The second item resumed again from its page, held as Jellyfin measures the bitrate for it; then let on, and
    // stopped as its file loads.
    t.resumedAgain = async (again = t.pm.streamInfos[1].item) => {
        t.pm.hold('precheck');
        t.pm.play({ items: [again], startPositionTicks: FIVE_MINUTES }).catch(() => {});
        await until(() => t.pm.held('precheck') > 0, 30000);
    };
    const second = item('second');
    await t.pick(second, { startPositionTicks: start });
    if (opts.twice) { await t.resumedAgain(second); }
    await t.loads();
    t.el = t.loading().pop();
    t.stopped = () => t.pm.reports.filter(r => r.kind === 'stopped' && r.ItemId === 'second').map(r => r.PositionTicks).join();
    t.begin = async () => { t.media.metadata(t.el, 600); await until(() => t.startedItems() === 'first,second', 30000); await followed(); };
    t.resumed = async (again, place) => { // over the first one, playing again
        await t.pick(item('first')); await t.loads(); await t.arrive(); await until(() => /first$/.test(t.startedItems()), 30000);
        await t.pick(again, { startPositionTicks: place }); await t.loads();
    };
    t.goesOn = async () => { t.pm.unhold('precheck'); t.pm.release('precheck'); await until(() => t.pm.held('playbackInfo') > 0, 30000); }; // as far as asking the server for its stream
    t.letOn = async () => { await t.goesOn(); await t.loads(); };
    t.stoppedAgain = async () => { await t.letOn(); await t.pm.stop(); await followed(); };
    t.fails = async () => {
        for (let tries = 0; tries < 5 && !t.stopped(); tries++) {
            const el = t.loading().pop();
            if (el) { t.media.fail(el, 4); }
            await followed();
            if (t.pm.held('playbackInfo')) { await t.fetched(); }
        }
    };
    t.told = () => `stopped at ${t.stopped()} counted ${appliedCount(t.w, 'loading-place')} checks ${checksOf(t)} failed ${t.w.__webClientFixes.failed}`;
    return t;
}
const placeKept = (t, checked = '', at = FIVE_MINUTES) => t.stopped() === String(at) && appliedCount(t.w, 'loading-place') === 1 && checksOf(t) === checked && !t.w.__webClientFixes.failed.length;
const keptAgain = t => t.stopped() === `${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(t.w, 'loading-place') === 1; // at its second stop too, counted once
const untold = t => !appliedCount(t.w, 'loading-place') && !checksOf(t) && !t.w.__webClientFixes.failed.length; // nothing counted or judged
test('loading-place', async check => {
    const [on, off, checked, watched, song, named, picked, failed] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f='), loadingAt('f=&c=loading-place'), loadingAt('f=&c=&w=loading-place'),
        loadingAt('f=loading-place', { song: true }), loadingAt('f=loading-place'), loadingAt('f=loading-place'), loadingAt('f=loading-place')]);
    for (const t of [on, off, checked, watched, song]) { await t.pm.stop(); await followed(); }
    await named.pm.stop(named.pm.getCurrentPlayer()); await followed();
    await picked.pick(filmItem('third')); await picked.fetched(); await followed();
    await failed.fails();
    check('loading-place: a film opened at 5:00, stopped while its file loads: reported stopped at 5:00, counted once', placeKept(on), on.told());
    check('loading-place: ...off: reported stopped at 0:00 (Jellyfin\'s bug)', off.stopped() === '0' && !appliedCount(off.w, 'loading-place'), off.told());
    check('loading-place: ...checking: the bug, and the place kept', placeKept(checked, 'loading-place:bug'), checked.told());
    check('loading-place: ...watching: this one\'s place lost, the bug reported', watched.stopped() === '0' && !appliedCount(watched.w, 'loading-place') && checksOf(watched) === 'loading-place:bug', watched.told());
    check('loading-place: ...a song: the place kept', placeKept(song), song.told());
    check('loading-place: ...a Stop naming the player (the now-playing bar\'s): the same', placeKept(named), named.told());
    check('loading-place: ...another film picked while it loads: the same', placeKept(picked), picked.told());
    check('loading-place: ...its file, and Jellyfin\'s retries of it, failing to load: the same', placeKept(failed), failed.told());
});
test('loading-place', async check => {
    // Left as Jellyfin reads it: an item that plays (gone back to its beginning, or at any place), one opened at its
    // beginning, a conversion that starts at the place itself, another plugin's player, a player that may not say
    // 'playing'. And a file whose first part is there, so that the browser is at the place by itself (#t=): as today,
    // so no sign of a fixed Jellyfin.
    const converted = t => { const play = t.video.play; t.video.play = function (o) { if (o.playerStartPositionTicks) { o.transcodingOffsetTicks = o.playerStartPositionTicks; } return play.apply(this, arguments); }; };
    const named = id => ({ parts: t => { t.video.id = id; } });
    const answers = pm => { // a Jellyfin that answers the place by itself
        const read = pm.getPlayerState;
        pm.getPlayerState = function (player) { const state = read.apply(this, arguments); state.PlayState.PositionTicks = state.PlayState.PositionTicks || player.streamInfo.playerStartPositionTicks; return state; };
    };
    const [playing, back, start, offset, other, expo, there, clean] = await Promise.all([{}, {}, { start: 0 }, { parts: converted }, named('otherplayer'), named('expovideoplayer'), {}, { made: answers }].map(o => loadingAt('f=&c=loading-place', o)));
    await playing.begin(); playing.media.advance(playing.el, 10);
    await back.begin(); back.pm.seek(0); await followed();
    there.media.honorFragment = true; there.media.metadata(there.el, 600, true); await followed();
    for (const t of [playing, back, start, offset, other, expo, there, clean]) { await t.pm.stop(); await followed(); }
    check('loading-place: an item that plays: stopped where it is, nothing counted or judged', Number(playing.stopped()) > FIVE_MINUTES && untold(playing), playing.told());
    check('loading-place: ...gone back to its beginning: stopped at 0:00', back.stopped() === '0' && untold(back), back.told());
    check('loading-place: an item opened at its beginning, stopped while it loads: at 0:00, nothing counted or judged', start.stopped() === '0' && untold(start), start.told());
    check('loading-place: a conversion that starts at the place: read right by Jellyfin, nothing counted or judged', offset.stopped() === String(FIVE_MINUTES) && untold(offset), offset.told());
    check('loading-place: another plugin\'s player: left alone', other.stopped() === '0' && untold(other), other.told());
    check('loading-place: ...a player that may not say it plays: left alone', expo.stopped() === '0' && untold(expo), expo.told());
    check('loading-place: the browser at the place by itself, the item not playing yet: at 5:00, no clean pass', there.stopped() === String(FIVE_MINUTES) && untold(there), there.told());
    check('loading-place: Jellyfin answering the place while the player is at 0: a clean pass', clean.stopped() === String(FIVE_MINUTES) && !appliedCount(clean.w, 'loading-place') && checksOf(clean) === 'loading-place:clean', clean.told());
});
test('loading-place', async check => {
    // An item that hasn't played keeps its saved place, whatever place it is opened at (a chapter; a card out of date),
    // sought to or retried from, and wherever that place is (the server has kept it before). refused: the browser
    // refuses to play it, and the user goes back to the beginning without playing it.
    const at = (start, saved) => loadingAt('f=&c=loading-place', { start, saved });
    const [chapter, retried, late, refused, none, versions] = await Promise.all([at(5500000000), at(5500000000), at(5500000000, 5500000000), at(FIVE_MINUTES), at(FIVE_MINUTES, 0), at(FIVE_MINUTES)]);
    versions.video.streamInfo.mediaSource.hasAlternateVersions = true;
    for (const t of [chapter, late, none, versions]) { await t.pm.stop(); await followed(); }
    await retried.fails();
    refused.media.honorFragment = true; refused.media.metadata(refused.el, 600, true); await followed();
    refused.pm.seek(0); await followed(); await refused.pm.stop(); await followed();
    check('loading-place: opened at a chapter, stopped while it loads: at its saved place', placeKept(chapter, 'loading-place:bug'), chapter.told());
    check('loading-place: ...its file, and Jellyfin\'s retries of it, failing to load: the same', placeKept(retried, 'loading-place:bug'), retried.told());
    check('loading-place: a saved place in a film\'s last tenth: kept', placeKept(late, 'loading-place:bug', 5500000000), late.told());
    check('loading-place: gone back to the beginning of an item that never played: at its saved place', placeKept(refused, 'loading-place:bug'), refused.told());
    check('loading-place: an item with no saved place, opened at a chapter: at 0:00 as without the fix, nothing counted or judged', none.stopped() === '0' && untold(none), none.told());
    check('loading-place: an item with several versions: the same', versions.stopped() === '0' && untold(versions), versions.told());
});
test('loading-place', async check => {
    // again: the same item object played, stopped at 6:00 and resumed (a details page gone back to), stopped as it
    // loads over another film. Then with stream-stop, whose own Stop during a reload answers where that one starts: an
    // item opened at a chapter, its file failing, and a Stop as Jellyfin's retry loads.
    const [again, both] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f=loading-place,stream-stop', { start: 5500000000 })]);
    await again.begin(); await again.pm.stop(); await followed();
    const played = again.stopped(), item = again.pm.streamInfos[1].item;
    item.UserData = { PlaybackPositionTicks: 3600000000 };
    await again.resumed(item, 3600000000);
    await again.pm.stop(); await followed();
    check('loading-place: an item resumed again from the page it was played from, stopped while it loads: at its new saved place', again.stopped() === `${played},3600000000` && appliedCount(again.w, 'loading-place') === 1, again.told());
    both.media.fail(both.el, 4); await followed();
    if (both.pm.held('playbackInfo')) { await both.fetched(); }
    await until(() => both.loading().length > 0, 30000);
    await both.pm.stop(both.video); await followed();
    check('loading-place: with stream-stop, a Stop while the retry of an item opened at a chapter loads: at its saved place', both.stopped() === String(FIVE_MINUTES), both.told());
});
test('loading-place', async check => {
    // An item that has played: its saved place is out of date, so a change of its stream, left while the new one loads,
    // is as Jellyfin has it (a limit).
    // UserData new since it plays, as its page has it from the server's message of the start (itemDetails/index.js v12.4 2101).
    const t = await streamStops(['loading-place'], { start: FIVE_MINUTES });
    t.pm.currentItem(t.player).UserData = { PlaybackPositionTicks: FIVE_MINUTES };
    await t.change(); await t.info(); await t.encodings();
    const loading = t.loading().length;
    await t.elsewhere(); await followed();
    const at = t.pm.reports.filter(r => r.kind === 'stopped').map(r => r.PositionTicks).join();
    check('loading-place: something else picked while the new stream of an item that has played loads: left to Jellyfin', loading === 1 && at === '0' && untold(t), `loading ${loading} at ${at}`);
});
test('loading-place', async check => {
    // An item resumed from its page, which has the server's new UserData as it plays (the message of its start), gone
    // back to its beginning and stopped there. And one resumed twice from a page that missed that message (hidden
    // meanwhile), so with the UserData of its first opening, stopped as it loads.
    const [back, twice] = await Promise.all([loadingAt('f=&c=loading-place'), loadingAt('f=loading-place')]), item = twice.pm.streamInfos[1].item;
    await back.begin(); back.pm.streamInfos[1].item.UserData = { PlaybackPositionTicks: FIVE_MINUTES };
    back.pm.seek(0); await followed(); await back.pm.stop(); await followed();
    await twice.begin(); await twice.pm.stop(); await followed();
    await twice.resumed(item, FIVE_MINUTES);
    await twice.pm.stop(); await followed();
    check('loading-place: an item that plays, its page given its UserData anew, gone back to its beginning: stopped at 0:00', back.stopped() === '0' && untold(back), back.told());
    check('loading-place: an item resumed again from a page with its old UserData, stopped while it loads: at that saved place', twice.stopped() === `${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(twice.w, 'loading-place') === 1, twice.told());
});
test('loading-place', async check => {
    // Resumed from its page while it still plays: the old stream goes on after a stall (playing) while Jellyfin
    // measures the bitrate for the new one. Stopped as that one loads.
    // back: the old stream gone back to its beginning, and stopped there, before the new one is asked for.
    const [t, back] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f=&c=loading-place')]);
    for (const p of [t, back]) {
        await p.begin(); await p.resumedAgain();
        p.el.dispatchEvent(new p.w.Event('playing')); await followed();
    }
    back.pm.seek(0); await followed(); await back.pm.stop(back.video); await followed();
    check('loading-place: ...the old stream gone back to its beginning and stopped meanwhile: at 0:00', back.stopped() === '0' && untold(back), back.told());
    await t.stoppedAgain();
    check('loading-place: an item resumed from its page while it plays, going on after a stall meanwhile, stopped while it loads: at its saved place', t.stopped() === `${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(t.w, 'loading-place') === 1, t.told());
});
test('loading-place', async check => {
    // The quality lowered before anything of a resumed film has loaded, then a Stop as the new stream loads: Jellyfin
    // asks for that one at 0:00, which isn't the place the film was opened at. With stream-early, which keeps that
    // stream the player's (Jellyfin alone goes back to the first one, opened at the place).
    const t = await loadingAt('f=loading-place,stream-stop,stream-early');
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
    await until(() => t.video.streamInfo.resetSubtitleOffset === false, 30000); await followed();
    const start = t.video.streamInfo.playerStartPositionTicks;
    await t.pm.stop(t.video); await followed();
    check('loading-place: a change of quality before a resumed film loads, then a Stop: at its saved place', start === 0 && placeKept(t), `from ${start} ${t.told()}`);
});
test('loading-place', async check => {
    // The same, the first stream playing at 5:00 after all while the new one waits for its source (updateVideoUrl's
    // request, or the first download of hls.js), and a Stop 20 s on: where the film is, not the new stream's 0:00.
    let wait = false;
    const t = await loadingAt('f=loading-place,stream-stop,stream-early', { updateVideoUrl: () => (wait ? new Promise(() => {}) : Promise.resolve()) });
    wait = true;
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
    await until(() => t.video.streamInfo.resetSubtitleOffset === false, 30000); await followed();
    t.media.honorFragment = true; t.media.metadata(t.el, 600); await followed(); t.media.advance(t.el, 20);
    const read = t.pm.getPlayerState(t.video).PlayState.PositionTicks;
    await t.pm.stop(t.video); await followed();
    check('loading-place: ...the first stream playing on meanwhile: stopped where it is', read === FIVE_MINUTES + 200000000 && t.stopped() === String(read), `read ${read} ${t.told()}`);
});
test('loading-place', async check => {
    // Resume pressed again as the first press's stream loads, which plays while Jellyfin measures the bitrate for the
    // second. Stopped as the second's loads.
    const t = await loadingAt('f=loading-place');
    await t.resumedAgain(); await t.begin(); await t.stoppedAgain();
    check('loading-place: an item resumed twice, the first stream playing before the second is asked for, stopped while the second loads: at its saved place', t.stopped() === `${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(t.w, 'loading-place') === 1, t.told());
});
test('loading-place', async check => {
    // Resume pressed again while the server is asked for the first press's stream: that stream reaches its player
    // with the second press's playOptions on its item (playbackmanager.js v12.4 2353), and plays. Stopped as the
    // second's loads. The plays' numbers (skipped-load's, next-stop's) tell the two apart; with neither, as before.
    const [numbered, stops, alone] = await Promise.all(['f=loading-place,skipped-load', 'f=loading-place,next-stop', 'f=loading-place'].map(f => loadingAt(f, { twice: true })));
    for (const t of [numbered, stops, alone]) { await t.begin(); await t.stoppedAgain(); }
    check('loading-place: an item resumed twice before the first press\'s stream reaches its player, that stream playing, stopped while the second loads: at its saved place', keptAgain(numbered), numbered.told());
    check('loading-place: ...the plays numbered for next-stop: the same', keptAgain(stops), stops.told());
    check('loading-place: ...no fix that numbers the plays on: at 0:00 as without the fix, nothing counted or judged', alone.stopped() === `${FIVE_MINUTES},0` && untold(alone), alone.told());
});
test('loading-place', async check => {
    // The same two presses. retried: the second's file fails, and the Stop comes as Jellyfin's retry of it (a change's
    // stream, with no number of its own) loads; with stream-stop, without which Jellyfin reports no such Stop. back: the second's stream plays too, is gone back to its beginning and
    // stopped there.
    const [retried, back] = await Promise.all(['f=loading-place,skipped-load,stream-stop', 'f=&c=loading-place,skipped-load'].map(f => loadingAt(f, { twice: true })));
    for (const t of [retried, back]) { await t.begin(); await t.letOn(); }
    retried.media.fail(retried.loading().pop(), 4); await followed();
    if (retried.pm.held('playbackInfo')) { await retried.fetched(); }
    await until(() => retried.loading().length > 0 && retried.video.streamInfo.resetSubtitleOffset === false, 30000);
    await retried.pm.stop(retried.video); await followed();
    back.media.metadata(back.loading().pop(), 600); await until(() => /second,second$/.test(back.startedItems()), 30000); await followed();
    back.pm.seek(0); await followed(); await back.pm.stop(); await followed();
    check('loading-place: an item resumed twice, the first press\'s stream playing, the second\'s failing, stopped while Jellyfin\'s retry loads: at its saved place', keptAgain(retried), retried.told());
    check('loading-place: ...the second press\'s stream playing too, gone back to its beginning: stopped at 0:00, nothing counted or judged', back.stopped() === `${FIVE_MINUTES},0` && untold(back), back.told());
});
test('loading-place', async check => {
    // The same two presses, the first's stream playing to 5:30, with skipped-load's numbers and with next-stop's.
    // changed: its quality is lowered while the second press is still held, the change's stream plays, the second goes
    // on and is stopped as its stream loads: a change's stream takes no number, so the second press keeps its own.
    // left: the same, the second going on while the change's stream loads: that one is of the play that has played,
    // and its stop is left to Jellyfin; the second's, as it loads, is at the saved place.
    // failed: the second press gets no stream (the server's answer fails), its number staying on the item's options;
    // the item is picked again from the queue and stopped as it loads: a play that is over numbers nothing.
    const HALF_A_MINUTE = 300000000, both = ['f=loading-place,skipped-load', 'f=loading-place,next-stop'];
    const run = (fixes, then) => Promise.all(fixes.map(async f => { const t = await loadingAt(f, { twice: true }); await t.begin(); t.media.advance(t.el, 30); await then(t); return t; }));
    const change = async t => {
        const n = t.pm.streamInfos.length;
        t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
        await until(() => t.pm.streamInfos.length > n && t.video.streamInfo.resetSubtitleOffset === false && t.loading().length > 0, 30000);
    };
    const [changed, left, failed] = await Promise.all([
        run(both, async t => { await change(t); t.media.metadata(t.loading().pop(), 600); await followed(); await t.stoppedAgain(); }),
        run(both, async t => { await change(t); await t.stoppedAgain(); }),
        run(both, async t => {
            await t.goesOn();
            t.pm.release('playbackInfo', new Error('no stream')); await followed();
            t.pm.setCurrentPlaylistItem(t.pm.streamInfos[1].item.PlaylistItemId); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
            await t.pm.stop(t.video); await followed();
        })]);
    const at = (t, places) => t.stopped() === places.join();
    for (const i of [0, 1]) {
        const by = i ? ' (next-stop\'s numbers)' : '';
        check('loading-place: an item resumed twice, the first press\'s stream playing, its quality changed and that stream playing before the second\'s comes, stopped while the second loads: at its saved place' + by, at(changed[i], [FIVE_MINUTES + HALF_A_MINUTE, FIVE_MINUTES]) && appliedCount(changed[i].w, 'loading-place') === 1, changed[i].told());
        check('loading-place: ...the second\'s coming while the change\'s stream loads: that one left to Jellyfin, the second at its saved place' + by, at(left[i], [0, FIVE_MINUTES]) && appliedCount(left[i].w, 'loading-place') === 1, left[i].told());
        check('loading-place: ...the second press getting no stream, the item picked again from the queue and stopped while it loads: at 0:00 as without the fix, nothing counted' + by, at(failed[i], [FIVE_MINUTES + HALF_A_MINUTE, 0]) && untold(failed[i]), failed[i].told());
    }
});
test('loading-place', async check => {
    // The same two presses, the first's stream playing to 5:30, and the item picked from the queue while the second
    // press is still held: the queue's stream is made with the item's playOptions (playbackmanager.js v12.4 3100), which
    // have the second press's number, and is that press's play for every fix that reads the numbers. Stopped as it
    // loads; then the second press let on (its own stream has no number by then) and stopped as it loads. A limit.
    // With next-stop, without which that first Stop leaves the film shown as playing, and reported stopped once more.
    const HALF_A_MINUTE = 300000000;
    const [numbered, stops, alone] = await Promise.all(['f=loading-place,skipped-load,next-stop', 'f=loading-place,next-stop', 'f=loading-place'].map(async f => {
        const t = await loadingAt(f, { twice: true });
        await t.begin(); t.media.advance(t.el, 30);
        t.pm.unhold('precheck'); // the held press stays held
        t.pm.setCurrentPlaylistItem(t.pm.streamInfos[1].item.PlaylistItemId); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
        await t.pm.stop(t.video); await followed();
        t.first = `${t.stopped()} counted ${appliedCount(t.w, 'loading-place')}`;
        if (f === 'f=loading-place') { return t; }
        t.pm.release('precheck'); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
        await t.pm.stop(t.video); await followed();
        return t;
    }));
    // later: the second press made once the first's stream has reached its player and plays, so with playOptions of
    // its own, which nothing has played for: the queue's stream and the press's own are both at the place fetched.
    // played: the same, but the queue's stream plays before the press goes on: something has played for the press's
    // playOptions by then, so its own stream, with no number, counts as played (Jellyfin's 0:00).
    const laterPress = (f, played) => loadingAt(f).then(async t => {
        await t.begin(); t.media.advance(t.el, 30); await t.resumedAgain();
        t.pm.unhold('precheck');
        t.pm.setCurrentPlaylistItem(t.pm.streamInfos[1].item.PlaylistItemId); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
        if (played) {
            const started = t.startedItems();
            t.media.metadata(t.loading().pop(), 600); await until(() => t.startedItems() !== started, 30000); await followed();
        } else {
            await t.pm.stop(t.video); await followed();
        }
        t.pm.release('precheck'); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
        await t.pm.stop(t.video); await followed();
        return t;
    });
    const BOTH = ['f=loading-place,skipped-load,next-stop', 'f=loading-place,next-stop'];
    const [later, played] = await Promise.all([Promise.all(BOTH.map(f => laterPress(f, false))), Promise.all(BOTH.map(f => laterPress(f, true)))]);
    const taken = t => t.first === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES} counted 1` && t.stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES},0` && appliedCount(t.w, 'loading-place') === 1;
    check('loading-place: an item resumed twice, picked from the queue while the second press is on its way, stopped while it loads: that press\'s play, at the place fetched with the item; the press\'s own stream then at 0:00', taken(numbered), `first ${numbered.first}; ${numbered.told()}`);
    check('loading-place: ...next-stop\'s numbers alone: the same', taken(stops), `first ${stops.first}; ${stops.told()}`);
    for (const t of later) {
        check('loading-place: ...the second press made after the first\'s stream reached its player: the queue\'s stream and the press\'s own both at the place fetched with the item', t.stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(t.w, 'loading-place') === 2, t.told());
    }
    for (const t of played) {
        check('loading-place: ...and once the queue\'s stream has played: the press\'s own stream, stopped while it loads, as Jellyfin reads it', t.stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES},0` && !appliedCount(t.w, 'loading-place'), t.told());
    }
    check('loading-place: ...no fix that numbers the plays on: the queue\'s stream at 0:00 as without the fix, nothing counted or judged', alone.first === `${FIVE_MINUTES + HALF_A_MINUTE},0 counted 0` && untold(alone), `first ${alone.first}; ${alone.told()}`);
});
test('loading-place', async check => {
    // Nothing playing, next-stop's numbers alone (skipped-load would refuse the first press's stream): a film's Resume
    // pressed twice before the server answers the first, each press's stream handed to the player in turn, the second's
    // file playing. Jellyfin's late start of the first press makes that one the player's stream again
    // (playbackmanager.js v12.4 3370). Gone back to its beginning and stopped there.
    const t = await firstStop('f=&c=loading-place,next-stop', { slow: true, film: true, registered: true });
    const item = Object.assign(filmItem('second'), { RunTimeTicks: 2 * FIVE_MINUTES, UserData: { PlaybackPositionTicks: FIVE_MINUTES } });
    const handed = async () => { const n = t.pm.streamInfos.length; await t.fetched(); await until(() => t.pm.streamInfos.length > n, 30000); await followed(); };
    await t.pick(item, { startPositionTicks: FIVE_MINUTES }); await t.pick(item, { startPositionTicks: FIVE_MINUTES });
    await handed(); await handed();
    t.media.metadata(t.loading().pop(), 600); await until(() => t.pm.streamInfos.every(s => s.started), 30000); await followed();
    t.pm.seek(0); await followed(); await t.pm.stop(t.video); await followed();
    const stopped = t.pm.reports.filter(r => r.kind === 'stopped').map(r => r.PositionTicks).join();
    check('loading-place: a film resumed twice over nothing, both streams handed over, the second\'s playing, gone back to its beginning: stopped at 0:00, nothing counted or judged', /(^|,)0$/.test(stopped) && untold(t), `stopped at ${stopped} counted ${appliedCount(t.w, 'loading-place')} checks ${checksOf(t)}`);
});
test('loading-place', async check => {
    // Queued first, resumed at 5:00 and played to its end (its place on the server cleared), then picked again from the
    // queue: Jellyfin opens the same item object, its UserData and place as they were at first. Stopped as it loads.
    // numbered: the plays numbered (skipped-load on): the item's play from the queue has no number, and is as it was.
    const replayed = async (fixes, change) => {
        const t = await loadingAt(fixes), item = t.pm.streamInfos[1].item;
        const asked = () => until(() => t.pm.held('playbackInfo') > 0, 30000), plays = async last => { t.media.metadata(t.loading().pop(), 600); await until(() => last.test(t.startedItems()), 30000); await followed(); };
        await t.begin(); await t.pm.stop(); await followed();
        await t.pick(item, { items: [item, filmItem('third')], startPositionTicks: FIVE_MINUTES }); await t.loads(); await plays(/second$/);
        item.UserData = { PlaybackPositionTicks: FIVE_MINUTES }; // the server's message of its start
        t.media.finish(t.element()); await asked(); await t.loads(); await plays(/third$/);
        t.pm.setCurrentPlaylistItem(item.PlaylistItemId); await asked(); await t.loads();
        if (change) {
            await plays(/second$/);
            t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
            if (t.pm.held('playbackInfo')) { await t.fetched(); }
            await until(() => t.video.streamInfo.resetSubtitleOffset === false && t.loading().length > 0, 30000);
            await t.pick(filmItem('fourth')); await t.fetched(); await followed();
            return t;
        }
        await t.pm.stop(); await followed();
        return t;
    };
    // changed: numbered too, the item picked from the queue plays again, its quality is lowered, and another film is
    // picked while that new stream (a change's, with no number of its own) loads: an item that has played, left to Jellyfin.
    const [t, numbered, changed] = await Promise.all(['f=&c=loading-place', 'f=&c=loading-place,skipped-load', 'f=&c=loading-place,skipped-load'].map((f, i) => replayed(f, i === 2)));
    check('loading-place: a film played to its end, picked again from the queue and stopped while it loads: not put back at its old place', /,0$/.test(t.stopped()) && untold(t), t.told());
    check('loading-place: ...the plays numbered: the same', /,0$/.test(numbered.stopped()) && untold(numbered), numbered.told());
    check('loading-place: ...playing again from the queue, its quality changed, another film picked while the new stream loads: left to Jellyfin', /,0$/.test(changed.stopped()) && untold(changed), changed.told());
});
test('loading-place', async check => {
    // With stream-position: a resumed film's first part there, then two changes, the second as the first one's stream
    // loads. stream-position reads where Jellyfin is, not the place loading-place answers.
    const [on, watched] = await Promise.all([loadingAt('f=loading-place,stream-position'), loadingAt('f=loading-place&c=stream-position')]);
    for (const t of [on, watched]) {
        t.media.honorFragment = true; t.media.metadata(t.el, 600, true); await followed(); t.media.honorFragment = false;
        t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
        await until(() => t.pm.changes.length === 1 && t.loading().length > 0, 30000);
        t.pm.setMaxStreamingBitrate({ maxBitrate: 2e6 }); await followed();
        t.asked = t.pm.changes.map(c => c.ticks).join();
    }
    check('loading-place: with stream-position, a second change while a resumed film loads: at 5:00 again, counted', on.asked === `${FIVE_MINUTES},${FIVE_MINUTES}` && appliedCount(on.w, 'stream-position') === 1, `asked at ${on.asked} ${on.told()}`);
    check('loading-place: ...stream-position checking: the bug, no clean pass', checksOf(watched) === 'stream-position:bug', `asked at ${watched.asked} ${watched.told()}`);
});
