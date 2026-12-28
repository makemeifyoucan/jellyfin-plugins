// ================================================================ loading-place (not reported)
'use strict';
const {
    appliedCount, AT_826, checksOf, filmItem, firstStop, followed, nextStops, quiet, songItem, streamStops, test, until, wait
} = require('../shared');

// A 10-minute item with a saved place at 5:00, opened there over another one that plays (Jellyfin's bug: over nothing,
// no player is current to report a stop), its file still loading (firstStop's slow). opts.song: two songs, else two
// films; opts.book: two audiobooks, in the audio player too. opts.start, opts.saved: the place asked for, the saved one.
// opts.made, opts.updateVideoUrl: as jellyfinPlayback's.
// opts.twice: the second item pressed again (resumedAgain) while the server is asked for its first press's stream.
// opts.parts(t): the players changed before anything plays. stopped(): the second item's stop reports, each as its
// position ('none' for a report with no position), then ' failed' for one marked Failed: LEFT is the fix's, for a
// stop before the play was answered. fails(): its file, and each of Jellyfin's retries, failing to load.
// AT_PAGE: a report at the saved place the item was opened at, where the play was answered or the start is reported.
// meanwhile(t): the second item's start and progress reports, each as its kind and stopOf's.
// opts.overSong: the first item is a song, so that the second, a film, is the video player's first.
const FIVE_MINUTES = 3000000000, LEFT = 'none failed', AT_PAGE = `${FIVE_MINUTES} failed`;
const stopOf = r => (r.PositionTicks === null || r.PositionTicks === undefined ? 'none' : String(r.PositionTicks)) + (r.Failed ? ' failed' : '');
const meanwhile = t => t.pm.reports.filter(r => r.ItemId === 'second' && r.kind !== 'stopped').map(r => `${r.kind} ${stopOf(r)}`);
const toldOf = t => `stopped at ${t.stopped()} counted ${appliedCount(t.w, 'loading-place')} checks ${checksOf(t)} failed ${t.w.__webClientFixes.failed}`;
async function loadingAt(fixes, opts = {}) {
    const t = await firstStop(fixes, { slow: true, made: opts.made, updateVideoUrl: opts.updateVideoUrl }), start = 'start' in opts ? opts.start : FIVE_MINUTES;
    const item = id => Object.assign((opts.song || opts.book ? songItem : filmItem)(id), opts.book && { Type: 'AudioBook' }, { RunTimeTicks: 2 * FIVE_MINUTES, UserData: { PlaybackPositionTicks: opts.saved === undefined ? FIVE_MINUTES : opts.saved } });
    if (opts.parts) { opts.parts(t); }
    await t.pick(opts.overSong ? songItem('first') : item('first')); await t.fetched(); await t.arrive();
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
    t.stopped = () => t.pm.reports.filter(r => r.kind === 'stopped' && r.ItemId === 'second').map(stopOf).join();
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
    t.told = () => toldOf(t);
    return t;
}
// No report with no position but a stop marked Failed: the server keeps a start or progress report's as the session's
// last, and takes an item stopped with none, in a stop that isn't marked Failed (its own, of a session gone quiet),
// for played (SessionManager.cs v12.4 655-661, 1195).
const sound = t => t.pm.reports.every(r => stopOf(r) !== 'none' && (stopOf(r) !== LEFT || r.kind === 'stopped')) && quiet(t);
const placeKept = (t, checked = '', at = LEFT) => t.stopped() === at && appliedCount(t.w, 'loading-place') === 1 && checksOf(t) === checked && sound(t);
const keptAgain = (t, at = LEFT) => t.stopped() === `${FIVE_MINUTES},${at}` && appliedCount(t.w, 'loading-place') === 1 && sound(t); // its second stop, counted once
const untold = t => !appliedCount(t.w, 'loading-place') && !checksOf(t) && sound(t); // nothing counted or judged
test('loading-place', async check => {
    const [on, off, checked, watched, book, song, named, picked, failed] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f='), loadingAt('f=&c=loading-place'), loadingAt('f=&c=&w=loading-place'),
        loadingAt('f=loading-place', { book: true }), loadingAt('f=&c=loading-place', { song: true }), loadingAt('f=loading-place'), loadingAt('f=loading-place'), loadingAt('f=loading-place')]);
    for (const t of [on, off, checked, watched, book, song]) { await t.pm.stop(); await followed(); }
    await named.pm.stop(named.pm.getCurrentPlayer()); await followed();
    await picked.pick(filmItem('third')); await picked.fetched(); await followed();
    await failed.fails();
    check('loading-place: a film opened at 5:00, stopped while its file loads: no position and failed, counted once', placeKept(on), on.told());
    check('loading-place: ...off: reported stopped at 0:00 (Jellyfin\'s bug)', off.stopped() === '0' && !appliedCount(off.w, 'loading-place'), off.told());
    check('loading-place: ...checking: the bug, and the same report', placeKept(checked, 'loading-place:bug'), checked.told());
    check('loading-place: ...watching: this one\'s place lost, the bug reported', watched.stopped() === '0' && !appliedCount(watched.w, 'loading-place') && checksOf(watched) === 'loading-place:bug', watched.told());
    check('loading-place: ...an audiobook in the audio player: the same', placeKept(book), book.told());
    check('loading-place: ...a song, which the server keeps no place for: at 0:00 as without the fix, nothing counted or judged', song.stopped() === '0' && untold(song), song.told());
    check('loading-place: ...a Stop naming the player (the now-playing bar\'s): the same', placeKept(named), named.told());
    check('loading-place: ...another film picked while it loads: the same', placeKept(picked), picked.told());
    check('loading-place: ...its file, and Jellyfin\'s retries of it, failing to load: the same', placeKept(failed), failed.told());
});
const answers = pm => { // a Jellyfin that answers the place by itself
    const read = pm.getPlayerState;
    pm.getPlayerState = function (player) { const state = read.apply(this, arguments); state.PlayState.PositionTicks = state.PlayState.PositionTicks || (player.streamInfo && player.streamInfo.playerStartPositionTicks) || 0; return state; };
};
test('loading-place', async check => {
    // Left as Jellyfin reads it: an item that plays (gone back to its beginning, or at any place), a conversion that
    // starts at the place itself, another plugin's player, a player that may not say 'playing'. And a file whose first
    // part is there, so that the browser is at the place by itself (#t=): as today, so no sign of a fixed Jellyfin.
    // start: opened at its beginning, with a place saved: that place is the server's to keep, and nothing is judged,
    // as a Jellyfin that handled this would read 0:00 there too.
    const converted = t => { const play = t.video.play; t.video.play = function (o) { if (o.playerStartPositionTicks) { o.transcodingOffsetTicks = o.playerStartPositionTicks; } return play.apply(this, arguments); }; };
    const named = id => ({ parts: t => { t.video.id = id; } });
    const [playing, back, start, offset, other, expo, there, clean] = await Promise.all([{}, {}, { start: 0 }, { parts: converted }, named('otherplayer'), named('expovideoplayer'), {}, { made: answers }].map(o => loadingAt('f=&c=loading-place', o)));
    await playing.begin(); playing.media.advance(playing.el, 10);
    await back.begin(); back.pm.seek(0); await followed();
    there.media.honorFragment = true; there.media.metadata(there.el, 600, true); await followed();
    for (const t of [playing, back, start, offset, other, expo, there, clean]) { await t.pm.stop(); await followed(); }
    check('loading-place: an item that plays: stopped where it is, nothing counted or judged', Number(playing.stopped()) > FIVE_MINUTES && untold(playing), playing.told());
    check('loading-place: ...gone back to its beginning: stopped at 0:00', back.stopped() === '0' && untold(back), back.told());
    check('loading-place: an item opened at its beginning, stopped while it loads: no position and failed, counted, nothing judged', placeKept(start), start.told());
    check('loading-place: a conversion that starts at the place: read right by Jellyfin, nothing counted or judged', offset.stopped() === String(FIVE_MINUTES) && untold(offset), offset.told());
    check('loading-place: another plugin\'s player: left alone', other.stopped() === '0' && untold(other), other.told());
    check('loading-place: ...a player that may not say it plays: left alone', expo.stopped() === '0' && untold(expo), expo.told());
    check('loading-place: the browser at the place by itself, the item not playing yet: at 5:00, no clean pass', there.stopped() === String(FIVE_MINUTES) && untold(there), there.told());
    check('loading-place: Jellyfin answering the place while the player is at 0: a clean pass', clean.stopped() === String(FIVE_MINUTES) && !appliedCount(clean.w, 'loading-place') && checksOf(clean) === 'loading-place:clean', clean.told());
});
test('loading-place', async check => {
    // An item that hasn't played has its stop marked failed, whatever place it is opened at (a chapter; a card out
    // of date), sought to or retried from, whatever place the page has for it (one in its last tenth, none) and
    // whichever of its versions plays. refused: the browser refuses to play it, and the user goes back to the beginning
    // without playing it.
    const at = (start, saved) => loadingAt('f=&c=loading-place', { start, saved });
    const [chapter, retried, late, refused, none, versions] = await Promise.all([at(5500000000), at(5500000000), at(5500000000, 5500000000), at(FIVE_MINUTES), at(FIVE_MINUTES, 0), at(FIVE_MINUTES)]);
    versions.video.streamInfo.mediaSource.hasAlternateVersions = true;
    for (const t of [chapter, late, none, versions]) { await t.pm.stop(); await followed(); }
    await retried.fails();
    refused.media.honorFragment = true; refused.media.metadata(refused.el, 600, true); await followed();
    refused.pm.seek(0); await followed(); await refused.pm.stop(); await followed();
    check('loading-place: opened at a chapter, stopped while it loads: no position and failed', placeKept(chapter, 'loading-place:bug'), chapter.told());
    check('loading-place: ...its file, and Jellyfin\'s retries of it, failing to load: the same', placeKept(retried, 'loading-place:bug'), retried.told());
    check('loading-place: a saved place in a film\'s last tenth: the same', placeKept(late, 'loading-place:bug'), late.told());
    check('loading-place: gone back to the beginning of an item that never played: the same', placeKept(refused, 'loading-place:bug'), refused.told());
    check('loading-place: an item the page has no saved place for, opened at a chapter: the same', placeKept(none, 'loading-place:bug'), none.told());
    check('loading-place: an item with several versions: the same', placeKept(versions, 'loading-place:bug'), versions.told());
});
test('loading-place', async check => {
    // again: the same item object played, stopped at 6:00 and resumed (a details page gone back to), stopped as it
    // loads over another film. Then with stream-stop, whose own Stop during a reload answers where that one starts: an
    // item opened at a chapter, its file failing, and a Stop as Jellyfin's retry loads: stream-stop leaves the state
    // loading-place marked failed as it is, with no position.
    const [again, both] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f=loading-place,stream-stop', { start: 5500000000 })]);
    await again.begin(); await again.pm.stop(); await followed();
    const played = again.stopped(), item = again.pm.streamInfos[1].item;
    item.UserData = { PlaybackPositionTicks: 3600000000 };
    await again.resumed(item, 3600000000);
    await again.pm.stop(); await followed();
    check('loading-place: an item resumed again from the page it was played from, stopped while it loads: no position and failed', again.stopped() === `${played},${LEFT}` && appliedCount(again.w, 'loading-place') === 1 && sound(again), again.told());
    both.media.fail(both.el, 4); await followed();
    if (both.pm.held('playbackInfo')) { await both.fetched(); }
    await until(() => both.loading().length > 0, 30000);
    await both.pm.stop(both.video); await followed();
    check('loading-place: with stream-stop, a Stop while the retry of an item opened at a chapter loads: no position and failed, stream-stop answering none over it', placeKept(both), both.told());
});
// jellyfin-web's film at 8:26 (streamStops) or, with opts.book, an audiobook, its quality changed and the new stream
// loading, then another item picked. stopped(): its stop reports, as loadingAt's. opts.beginning: gone back to its beginning first.
async function changedAndLeft(fixes, opts = {}) {
    const t = await streamStops(fixes, opts);
    if (opts.book) { t.pm.currentItem(t.player).Type = 'AudioBook'; }
    t.stopped = () => t.pm.reports.filter(r => r.kind === 'stopped').map(stopOf).join();
    t.told = () => toldOf(t);
    if (opts.beginning) { t.pm.seek(0); await followed(); }
    await t.change(); await t.info(); await t.encodings();
    t.loads = t.loading().length;
    if (opts.leaves !== false) { await t.elsewhere(); await followed(); }
    return t;
}
test('loading-place', async check => {
    // An item that has played, left while a change's stream loads: at the place it was at, not marked failed, as the
    // page knows that place better than the server does.
    const [on, off, checked, watched, book, song, beginning, other] = await Promise.all([['f=loading-place'], ['f='], ['f=&c=loading-place'], ['f=&c=&w=loading-place'],
        ['f=loading-place', { song: true, book: true }], ['f=&c=loading-place', { song: true }], ['f=&c=loading-place', { beginning: true }], ['f=&c=loading-place', { other: true }]].map(a => changedAndLeft(...a)));
    const kept = (t, checked) => t.loads === 1 && placeKept(t, checked, String(AT_826));
    check('loading-place: a film\'s quality changed at 8:26, another item picked while the new stream loads: stopped at 8:26, counted once', kept(on), on.told());
    check('loading-place: ...off: at 0:00 (Jellyfin\'s bug)', off.loads === 1 && off.stopped() === '0', off.told());
    check('loading-place: ...checking: the bug, and at 8:26', kept(checked, 'loading-place:bug'), checked.told());
    check('loading-place: ...watching: this place lost, the bug reported', watched.stopped() === '0' && !appliedCount(watched.w, 'loading-place') && checksOf(watched) === 'loading-place:bug', watched.told());
    check('loading-place: ...an audiobook in the audio player: the same', kept(book), book.told());
    check('loading-place: ...a song, which the server keeps no place for: left to Jellyfin', song.stopped() === '0' && untold(song), song.told());
    check('loading-place: ...gone back to its beginning before the change: at 0:00, nothing counted or judged', beginning.stopped() === '0' && untold(beginning), beginning.told());
    check('loading-place: ...another plugin\'s player: left alone', other.stopped() === '0' && untold(other), other.told());
});
test('loading-place', async check => {
    // stopped: a Stop there, with stream-stop, without which Jellyfin drops it: where the film was, not where the new
    // stream starts (the film sought on after the change was asked for).
    // twice: a second change while the first one's stream loads. plays: the new stream plays on for 20 s: Jellyfin's own
    // reading again. paused: a Pause while it loads ends the play's wait, which Jellyfin takes for its start.
    const loading = f => changedAndLeft(f, { leaves: false });
    const [twice, plays, paused] = await Promise.all(['f=loading-place,stream-position', 'f=&c=loading-place', 'f=loading-place'].map(loading));
    const stopped = await streamStops('f=loading-place,stream-stop');
    await stopped.change(); stopped.pm.seek(AT_826 + 300000000); await followed();
    await stopped.info(); await stopped.encodings(); await stopped.stop(); await followed();
    await twice.change(); await twice.info(); await twice.encodings(); await twice.elsewhere(); await followed();
    await plays.plays(); plays.media.advance(plays.loading()[0] || plays.elem, 20); await plays.elsewhere(); await followed();
    paused.pm.pause(); await followed();
    const meanwhile = paused.progress().slice(-1)[0];
    await paused.elsewhere(); await followed();
    check('loading-place: a Stop as the new stream loads: where the film was, by then further on than where that stream starts', stopped.stopped().join() === String(AT_826 + 300000000) && appliedCount(stopped.w, 'loading-place') === 1 && quiet(stopped), stopped.stopped().join());
    check('loading-place: a second change while the first one\'s stream loads, then another item picked: at 8:26', twice.stopped() === String(AT_826) && quiet(twice), twice.told());
    check('loading-place: the new stream playing on for 20 s: where it is, nothing counted or judged', plays.stopped() === String(AT_826 + 200000000) && untold(plays), plays.told());
    check('loading-place: paused while the new stream loads: reported at 8:26 then, and as it is left', meanwhile === AT_826 && paused.stopped() === String(AT_826), `${meanwhile} ${paused.told()}`);
});
test('loading-place', async check => {
    // Gone back to the beginning while a change's stream loads, or by a seek that has the film converted anew from there
    // (a stream that isn't HLS): 0:00 is the user's.
    const sought = await changedAndLeft('f=&c=loading-place', { leaves: false }), anew = await streamStops('f=&c=loading-place', { http: true });
    sought.pm.seek(0); await followed();
    anew.pm.seek(0); await followed(); await anew.info(); await anew.encodings();
    for (const t of [sought, anew]) { await t.elsewhere(); await followed(); }
    const stopped = await changedAndLeft('f=loading-place,stream-stop', { leaves: false });
    stopped.pm.seek(0); await followed(); await stopped.stop(); await followed();
    check('loading-place: with stream-stop, 0:00 sought while a change\'s stream loads, then Stop: at 0:00', stopped.stopped() === '0' && !appliedCount(stopped.w, 'loading-place') && quiet(stopped), stopped.told());
    check('loading-place: 0:00 sought while a change\'s stream loads, then another item picked: at 0:00, nothing counted or judged', sought.stopped() === '0' && untold(sought), sought.told());
    check('loading-place: ...a seek to 0:00 that loads the film anew, another picked meanwhile: the same', anew.stopped().join() === '0' && untold(anew), `${anew.stopped()} ${toldOf(anew)}`);
});
test('loading-place', async check => {
    // Gone back to 0:00, then played to 8:26, and changed twice, Jellyfin having the second change's stream start at 0
    // (stream-position off): the seek was carried out long before.
    const t = await streamStops('f=loading-place');
    t.pm.seek(0); await followed(); t.media.advance(t.elem, AT_826 / 10000000);
    for (let i = 0; i < 2; i++) { await t.change(); await t.info(); await t.encodings(); }
    await t.elsewhere(); await followed();
    check('loading-place: a film gone back to 0:00 and played to 8:26, left while a second change\'s stream loads: at 8:26', t.pm.changes.slice(-1)[0].ticks === 0 && t.stopped().join() === String(AT_826), `${t.pm.changes.map(c => c.ticks)} ${t.stopped()}`);
});
test('loading-place', async check => {
    // An episode ends, Stop is pressed while the next one is asked for, and a film picked, which plays for 100 s: the next
    // episode's play comes then, and next-stop keeps it from starting. The film's quality is changed and it is left.
    const t = await nextStops('f=loading-place,next-stop', 'video'), film = filmItem('picked');
    await t.ends(); await t.user(); await t.stop();
    t.pm.unhold('playbackInfo'); await t.pick(film); await t.load();
    const el = t.loading()[0] || t.elements().filter(v => v.isConnected).pop();
    t.media.advance(el, 100);
    const plays = t.video.plays;
    await t.fetch(); await followed();
    const kept = t.pm.currentItem(t.video).Id === 'picked' && t.video.plays === plays;
    t.media.advance(el, 1);
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, t.video); await followed(); await until(() => t.loading().length > 0, 30000);
    await t.pick(songItem('song9')); await followed();
    const stopped = t.pm.reports.filter(r => r.kind === 'stopped' && r.ItemId === 'picked').map(stopOf).join();
    check('loading-place: a film left as its new quality loads, the play of an episode stopped before having come while it played: at 1:41, not failed', kept && stopped === '1010000000' && appliedCount(t.w, 'loading-place') === 1, `kept ${kept} stopped ${stopped} ${checksOf(t)}`);
});
test('loading-place', async check => {
    // Left while a seek still waits for its part of the film, the player giving the time before it: at the place sought to.
    const [on, off] = await Promise.all(['f=&c=loading-place', 'f='].map(async f => {
        const t = await streamStops(f);
        Object.defineProperty(t.elem, 'seeking', { get: () => true });
        Object.defineProperty(t.elem, 'currentTime', { get: () => 540, set() {} });
        t.pm.seek(5400000000); await t.elsewhere(); await followed();
        return t;
    }));
    check('loading-place: a film sought from 8:26 to 9:00, left while that hangs: at 9:00, counted; off, at 8:26', on.stopped().join() === '5400000000' && appliedCount(on.w, 'loading-place') === 1 && checksOf(on) === 'loading-place:bug' && off.stopped().join() === String(AT_826), `${on.stopped()} ${toldOf(on)} | ${off.stopped()}`);
});
test('loading-place', async check => {
    // With stream-position, a film's quality changed while its file first loads, the server not answering yet. chapter:
    // opened at a chapter at 2:00, its saved place at 5:00, and stopped. picked: another film picked, and stopped as it
    // loads: not reported at the first one's place.
    const TWO_MINUTES = 1200000000, asked = async t => { t.pm.hold('changeInfo'); t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await until(() => t.pm.held('changeInfo') > 0, 30000); };
    const [chapter, picked] = await Promise.all([{ start: TWO_MINUTES }, {}].map(o => loadingAt('f=loading-place,stream-position,stream-stop', o)));
    await asked(chapter);
    await chapter.pm.stop(); await followed();
    await asked(picked);
    await picked.pick(filmItem('third')); await picked.loads(); await picked.pm.stop(); await followed();
    const third = picked.pm.reports.filter(r => r.kind === 'stopped' && r.ItemId === 'third').map(stopOf).join();
    check('loading-place: with stream-position, a film opened at a chapter, its quality changed as it loads, then stopped: no position and failed', chapter.stopped() === LEFT && sound(chapter), chapter.told());
    check('loading-place: ...another film picked meanwhile, and stopped as it loads: no place of the first one\'s', third === LEFT && sound(picked), `${third} ${picked.told()}`);
});
test('loading-place', async check => {
    // A converted film whose pieces fail: hls.js gives up, which empties the element, and Jellyfin asks the server for
    // another stream. What is reported meanwhile, and the stop as another item is picked, is at the place.
    const [on, off] = await Promise.all(['f=loading-place', 'f='].map(async f => {
        const t = await streamStops(f, { hls: true });
        await t.givesUp();
        await followed();
        t.pm.progress(); await followed();
        t.reported = t.progress().slice(-1)[0];
        await t.elsewhere(); await followed();
        t.at = `${t.reported} then ${t.stopped()}`;
        return t;
    }));
    check('loading-place: a converted film whose pieces fail, another item picked before Jellyfin\'s retry: reported and stopped at 8:26', on.at === `${AT_826} then ${AT_826}` && appliedCount(on.w, 'loading-place') === 1 && quiet(on), on.at);
    check('loading-place: ...off: at 0:00, by itself and as it is left (Jellyfin\'s bug)', off.at === '0 then 0', off.at);
});
test('loading-place', async check => {
    // A Jellyfin that answers the place while a change's stream loads: a clean pass.
    const t = await loadingAt('f=&c=loading-place', { made: answers });
    await t.begin();
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
    await until(() => t.video.streamInfo.resetSubtitleOffset === false && t.loading().length > 0, 30000);
    await t.pick(filmItem('third')); await t.fetched(); await followed();
    check('loading-place: Jellyfin answering the place while a change\'s stream loads: a clean pass', t.stopped() === String(FIVE_MINUTES) && !appliedCount(t.w, 'loading-place') && checksOf(t) === 'loading-place:clean', t.told());
});
test('loading-place', async check => {
    // An item resumed from its page, which has the server's new UserData as it plays (the message of its start), gone
    // back to its beginning and stopped there. And one played, stopped and resumed again from a page that missed that
    // message (hidden meanwhile), so with the UserData of its first opening, stopped as it loads.
    const [back, twice] = await Promise.all([loadingAt('f=&c=loading-place'), loadingAt('f=loading-place')]), item = twice.pm.streamInfos[1].item;
    await back.begin(); back.pm.streamInfos[1].item.UserData = { PlaybackPositionTicks: FIVE_MINUTES };
    back.pm.seek(0); await followed(); await back.pm.stop(); await followed();
    await twice.begin(); await twice.pm.stop(); await followed();
    await twice.resumed(item, FIVE_MINUTES);
    await twice.pm.stop(); await followed();
    check('loading-place: an item that plays, its page given its UserData anew, gone back to its beginning: stopped at 0:00', back.stopped() === '0' && untold(back), back.told());
    check('loading-place: an item resumed again from a page with its old UserData, stopped while it loads: no position and failed', keptAgain(twice), twice.told());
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
    check('loading-place: an item resumed from its page while it plays, going on after a stall meanwhile, stopped while it loads: no position and failed', keptAgain(t), t.told());
});
test('loading-place', async check => {
    // Another device picked in the cast menu while the file loads: jellyfin-web reads what plays here to play it there,
    // from that place (remotecontrolautoplay.js v12.4 5-24), then stops it here.
    const [on, off, checked] = await Promise.all(['f=loading-place', 'f=', 'f=&c=loading-place'].map(fixes => loadingAt(fixes)));
    for (const t of [on, off, checked]) {
        t.asked = [];
        const cast = { name: 'Chromecast', id: 'cast', isLocalPlayer: false, play: o => { t.asked.push(o.startPositionTicks); return Promise.resolve(); } };
        t.pm.attach(cast);
        t.pm.setActivePlayer(cast, { id: 'tv', supportedCommands: [] });
        await followed();
    }
    check('loading-place: a resumed film moved to another device while it loads: it goes on there from its place, which the stop here keeps', on.asked.join() === String(FIVE_MINUTES) && placeKept(on, '', AT_PAGE), `${on.asked} ${on.told()}`);
    check('loading-place: ...off: from 0:00 (Jellyfin\'s bug)', off.asked.join() === '0' && off.stopped() === '0', `${off.asked} ${off.told()}`);
    check('loading-place: ...checking: the bug, and from its place', checked.asked.join() === String(FIVE_MINUTES) && placeKept(checked, 'loading-place:bug', AT_PAGE), `${checked.asked} ${checked.told()}`);
});
test('loading-place', async check => {
    // The quality lowered before anything of a resumed film has loaded, then a Stop as the new stream loads: Jellyfin
    // asks for that one at 0:00, which isn't the place the film was opened at. With stream-early, which keeps that
    // stream the player's (Jellyfin alone goes back to the first one, opened at the place), and stream-stop, which
    // answers the new stream's start, but not over a state marked failed.
    const t = await loadingAt('f=loading-place,stream-stop,stream-early');
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
    await until(() => t.video.streamInfo.resetSubtitleOffset === false, 30000); await followed();
    const start = t.video.streamInfo.playerStartPositionTicks;
    await t.pm.stop(t.video); await followed();
    check('loading-place: a change of quality before a resumed film loads, then a Stop: no position and failed, the film not played yet', start === 0 && placeKept(t), `from ${start} ${t.told()}`);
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
    check('loading-place: an item resumed twice, the first stream playing before the second is asked for, stopped while the second loads: no position and failed', keptAgain(t), t.told());
});
test('loading-place', async check => {
    // Resume pressed again while the server is asked for the first press's stream: that stream reaches its player
    // with the second press's playOptions on its item (playbackmanager.js v12.4 2353), and plays. Stopped as the
    // second's loads: its player was handed it since it last said 'playing', whichever fixes number the plays.
    const [numbered, stops, alone] = await Promise.all(['f=loading-place,skipped-load', 'f=loading-place,next-stop', 'f=loading-place'].map(f => loadingAt(f, { twice: true })));
    for (const t of [numbered, stops, alone]) { await t.begin(); await t.stoppedAgain(); }
    check('loading-place: an item resumed twice before the first press\'s stream reaches its player, that stream playing, stopped while the second loads: no position and failed', keptAgain(numbered), numbered.told());
    check('loading-place: ...the plays numbered for next-stop: the same', keptAgain(stops), stops.told());
    check('loading-place: ...no fix that numbers the plays on: the same', keptAgain(alone), alone.told());
});
test('loading-place', async check => {
    // The same two presses. retried: the second's file fails, and the Stop comes as Jellyfin's retry of it (a change's
    // stream) loads; with stream-stop, without which Jellyfin reports no such Stop, and which leaves the state marked
    // failed as it is. Both presses share one opening, which has played by then: so what Jellyfin reports of the failed
    // play is at 0:00, as without the fix, and the stop isn't counted.
    // back: the second's stream plays too, is gone back to its beginning and stopped there.
    const [retried, back] = await Promise.all(['f=loading-place,skipped-load,stream-stop', 'f=&c=loading-place,skipped-load'].map(f => loadingAt(f, { twice: true })));
    for (const t of [retried, back]) { await t.begin(); await t.letOn(); }
    retried.media.fail(retried.loading().pop(), 4); await followed();
    if (retried.pm.held('playbackInfo')) { await retried.fetched(); }
    await until(() => retried.loading().length > 0 && retried.video.streamInfo.resetSubtitleOffset === false, 30000);
    await retried.pm.stop(retried.video); await followed();
    back.media.metadata(back.loading().pop(), 600); await until(() => /second,second$/.test(back.startedItems()), 30000); await followed();
    back.pm.seek(0); await followed(); await back.pm.stop(); await followed();
    check('loading-place: an item resumed twice, the first press\'s stream playing, the second\'s failing, stopped while Jellyfin\'s retry loads: no position and failed, not counted (reported at 0:00 before it)', retried.stopped() === `${FIVE_MINUTES},${LEFT}` && untold(retried) && meanwhile(retried).includes('progress 0 failed'), `${meanwhile(retried).join()} ${retried.told()}`);
    check('loading-place: ...the second press\'s stream playing too, gone back to its beginning: stopped at 0:00, nothing counted or judged', back.stopped() === `${FIVE_MINUTES},0` && untold(back), back.told());
});
test('loading-place', async check => {
    // The same two presses, the first's stream playing to 5:30, with skipped-load's numbers and with next-stop's.
    // changed: its quality is lowered while the second press is still held, the change's stream plays, the second goes
    // on and is stopped as its stream loads.
    // left: the same, the second going on while the change's stream loads: that one is of the item that has played,
    // and is stopped where it was; the second's, as it loads, is marked failed.
    // failed: the second press gets no stream (the server's answer fails); the item is picked again from the queue and
    // stopped as it loads.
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
        check('loading-place: an item resumed twice, the first press\'s stream playing, its quality changed and that stream playing before the second\'s comes, stopped while the second loads: no position and failed' + by, at(changed[i], [FIVE_MINUTES + HALF_A_MINUTE, LEFT]) && appliedCount(changed[i].w, 'loading-place') === 1 && sound(changed[i]), changed[i].told());
        check('loading-place: ...the second\'s coming while the change\'s stream loads: that one stopped at 5:30, the second with no position and failed' + by, at(left[i], [FIVE_MINUTES + HALF_A_MINUTE, LEFT]) && appliedCount(left[i].w, 'loading-place') === 2 && sound(left[i]), left[i].told());
        check('loading-place: ...the second press getting no stream, the item picked again from the queue and stopped while it loads: no position and failed' + by, at(failed[i], [FIVE_MINUTES + HALF_A_MINUTE, LEFT]) && appliedCount(failed[i].w, 'loading-place') === 1 && sound(failed[i]), failed[i].told());
    }
});
test('loading-place', async check => {
    // The same two presses, the first's stream playing to 5:30, and the item picked from the queue while the second
    // press is still held (the queue's stream is made with the item's playOptions, playbackmanager.js v12.4 3100).
    // Stopped as it loads; then the second press let on: asked for before that Stop, it goes no further. With next-stop,
    // without which that Stop leaves the film shown as playing, and reported stopped once more.
    const HALF_A_MINUTE = 300000000;
    const [numbered, stops, alone] = await Promise.all(['f=loading-place,skipped-load,next-stop', 'f=loading-place,next-stop', 'f=loading-place'].map(async f => {
        const t = await loadingAt(f, { twice: true });
        await t.begin(); t.media.advance(t.el, 30);
        t.pm.unhold('precheck'); // the held press stays held
        t.pm.setCurrentPlaylistItem(t.pm.streamInfos[1].item.PlaylistItemId); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads();
        await t.pm.stop(t.video); await followed();
        t.first = `${t.stopped()} counted ${appliedCount(t.w, 'loading-place')}`;
        if (f !== 'f=loading-place') { t.pm.release('precheck'); await followed(); await wait(1500); }
        return t;
    }));
    // later: the second press made once the first's stream has reached its player and plays: the same.
    // played: the same, but the queue's stream plays before the press goes on: with skipped-load the press, the older,
    // goes no further; without, that stream is stopped where it is, and the press's own, stopped as it loads, hasn't
    // played.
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
        t.first = `${t.stopped()} counted ${appliedCount(t.w, 'loading-place')}`;
        t.pm.release('precheck'); await followed(); await wait(1500);
        if (t.pm.held('playbackInfo')) { await t.loads(); }
        if (played) { await t.pm.stop(t.video); await followed(); }
        return t;
    });
    const BOTH = ['f=loading-place,skipped-load,next-stop', 'f=loading-place,next-stop'];
    const [later, played] = await Promise.all([Promise.all(BOTH.map(f => laterPress(f, false))), Promise.all(BOTH.map(f => laterPress(f, true)))]);
    const taken = t => t.first === `${FIVE_MINUTES + HALF_A_MINUTE},${LEFT} counted 1` && t.stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${LEFT}` && appliedCount(t.w, 'loading-place') === 1 && !t.pm.getCurrentPlayer() && sound(t);
    check('loading-place: an item resumed twice, picked from the queue while the second press is on its way, stopped while it loads: no position and failed, and the press goes no further', taken(numbered), `first ${numbered.first}; ${numbered.told()}`);
    check('loading-place: ...next-stop\'s numbers alone: the same', taken(stops), `first ${stops.first}; ${stops.told()}`);
    for (const t of later) {
        check('loading-place: ...the second press made after the first\'s stream reached its player: the same', taken(t), `first ${t.first}; ${t.told()}`);
    }
    check('loading-place: ...and once the queue\'s stream has played: it plays on, and is stopped where it is', played[0].stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES}` && !appliedCount(played[0].w, 'loading-place') && sound(played[0]), played[0].told());
    {
        const t = played[1];
        check('loading-place: ...next-stop\'s numbers alone: that one stopped where it is, the press\'s own stream, stopped while it loads, with no position and failed', t.stopped() === `${FIVE_MINUTES + HALF_A_MINUTE},${FIVE_MINUTES},${LEFT}` && appliedCount(t.w, 'loading-place') === 1 && sound(t), t.told());
    }
    check('loading-place: ...no fix that numbers the plays on: the queue\'s stream the same', alone.first === `${FIVE_MINUTES + HALF_A_MINUTE},${LEFT} counted 1` && sound(alone), `first ${alone.first}; ${alone.told()}`);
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
    // Opened at 5:00 where the browser refuses to start it: Jellyfin has it as started, at 0:00 with its length known.
    // Then Play: the player says 'playing', and goes to 5:00, which is awaited; stopped by then. noted: a report was made
    // before Play.
    const refused = async (fixes, noted) => {
        const t = await loadingAt(fixes), stream = t.pm.streamInfos[1];
        stream.started = true;
        t.media.durations = () => 600; t.el.dispatchEvent(new t.w.Event('durationchange'));
        Object.defineProperties(t.el, { readyState: { get: () => 4 }, duration: { get: () => 600 }, currentTime: { get: () => 0, set() {} } });
        if (noted) { t.pm.getPlayerState(t.video); }
        t.w.Events.trigger(t.video, 'playing');
        Object.defineProperty(t.el, 'seeking', { get: () => true });
        return t.pm.getPlayerState(t.video).PlayState.PositionTicks;
    };
    const [on, first, alone, off] = await Promise.all([refused('f=loading-place,stream-position', true), refused('f=loading-place,stream-position'), refused('f=loading-place'), refused('f=')]);
    check('loading-place: a film opened at 5:00 that the browser refuses to start, then Play, its place awaited: at 5:00, a report before it or not; off, at 0:00', [on, first, alone].every(at => at === FIVE_MINUTES) && !off, `${on} ${first} ${alone} | ${off}`);
});
test('loading-place', async check => {
    // A Live TV channel, its quality changed, left as the new stream loads: the server keeps no place for it.
    const t = await streamStops('f=&c=loading-place');
    t.pm.currentItem(t.player).Type = 'TvChannel';
    await t.change(); await t.info(); await t.encodings(); await t.elsewhere(); await followed();
    check('loading-place: a Live TV channel left as its new quality loads: nothing counted or judged', !appliedCount(t.w, 'loading-place') && !checksOf(t), `${appliedCount(t.w, 'loading-place')} ${checksOf(t)}`);
});
test('loading-place', async check => {
    // One stopped before it starts, television or radio: marked failed, or the server would set its last-played date and
    // tell its plugins that it was played to its end.
    const [tv, radio] = await Promise.all([{ Type: 'TvChannel' }, { Type: 'LiveTvChannel', MediaType: 'Audio' }].map(async kind => {
        const t = await loadingAt('f=loading-place', { start: 0, saved: 0, song: kind.MediaType === 'Audio' });
        Object.assign(t.pm.streamInfos[1].item, kind);
        await t.pm.stop(); await followed();
        return t;
    }));
    check('loading-place: a Live TV channel stopped as it loads, television or radio: failed, not counted', [tv, radio].every(t => /failed$/.test(t.stopped()) && !appliedCount(t.w, 'loading-place')), `${tv.stopped()} ${radio.stopped()} ${appliedCount(tv.w, 'loading-place')}`);
});
test('loading-place', async check => {
    // A film picked twice, each pick fetching the item for itself, and the first pick's answer the last to come:
    // skipped-load keeps that play from starting. Left at 1:40, as its new quality loads.
    const t = await firstStop('f=loading-place,skipped-load', { slow: true, film: true, registered: true });
    await t.pick(filmItem('film1')); t.pm.unhold('playbackInfo'); t.pm.play({ items: [filmItem('film1')] });
    await until(() => t.element(), 30000); await followed();
    await t.fetched(); await t.arrive(); await until(() => t.plays(), 30000);
    t.media.advance(t.element(), 100); await followed();
    t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, t.video); await until(() => t.loading().length > 0, 30000);
    t.pm.play({ items: [songItem('song9')] }); await until(() => t.pm.reports.some(r => r.kind === 'stopped'), 30000);
    const stopped = t.pm.reports.filter(r => r.kind === 'stopped').map(stopOf).join();
    check('loading-place: a film picked twice, the first pick\'s play the later one and kept from starting, left as its new quality loads: at 1:40, not failed', stopped === '1000000000', stopped);
});
test('loading-place', async check => {
    // Queued first, resumed at 5:00 and played to its end (its place on the server cleared), then picked again from the
    // queue: Jellyfin opens the same item object, its UserData and place as they were at first (playbackmanager.js
    // v12.4 3100). Stopped as it loads: marked failed, so the server keeps what it has, the played mark and no place.
    // numbered: the plays numbered (skipped-load on): the same.
    // (Its end is reported stopped twice, the second time as the next film is handed over, at 0:00 in the fake.)
    // halfway: left by Next at 5:20 instead, the place the server has by then, and picked again: the same report.
    // fresh: a film the page has no place for, opened at its beginning, left by Next at 0:20 and picked again: the
    // same report, counted and not judged, as a Jellyfin that handled this would read 0:00 for it too.
    // failed: played to its end, picked again, and its file fails: what Jellyfin reports as started and in progress is
    // at 0:00, not at the 5:00 the page still has, which would put a finished film back in Continue Watching.
    const replayed = async (fixes, { change, halfway, fails, place = FIVE_MINUTES } = {}) => {
        const t = await loadingAt(fixes, { start: place, saved: place }), item = t.pm.streamInfos[1].item;
        const asked = () => until(() => t.pm.held('playbackInfo') > 0, 30000), plays = async last => { t.media.metadata(t.loading().pop(), 600); await until(() => last.test(t.startedItems()), 30000); await followed(); };
        await t.begin(); await t.pm.stop(); await followed();
        await t.pick(item, { items: [item, filmItem('third')], startPositionTicks: place }); await t.loads(); await plays(/second$/);
        item.UserData = { PlaybackPositionTicks: place }; // the server's message of its start
        if (halfway) { t.media.advance(t.element(), 20); t.pm.nextTrack(); } else { t.media.finish(t.element()); }
        await asked(); await t.loads(); await plays(/third$/);
        t.pm.setCurrentPlaylistItem(item.PlaylistItemId); await asked(); await t.loads();
        if (change) {
            await plays(/second$/);
            t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); await followed();
            if (t.pm.held('playbackInfo')) { await t.fetched(); }
            await until(() => t.video.streamInfo.resetSubtitleOffset === false && t.loading().length > 0, 30000);
            await t.pick(filmItem('fourth')); await t.fetched(); await followed();
            return t;
        }
        if (fails) { t.pm.reports.length = 0; await t.fails(); return t; }
        await t.pm.stop(); await followed();
        return t;
    };
    // changed: numbered too, the item picked from the queue plays again, its quality is lowered, and another film is
    // picked while that new stream (a change's) loads: an item that has played, stopped where it was.
    const CHECKED = 'f=&c=loading-place', NUMBERED = CHECKED + ',skipped-load';
    const [t, numbered, changed, halfway, fresh, failed] = await Promise.all([replayed(CHECKED), replayed(NUMBERED), replayed(NUMBERED, { change: true }), replayed(CHECKED, { halfway: true }), replayed(CHECKED, { halfway: true, place: 0 }), replayed(CHECKED, { fails: true })]);
    const again = (p, before) => p.stopped() === `${FIVE_MINUTES},${before},${LEFT}` && appliedCount(p.w, 'loading-place') === 1 && checksOf(p) === 'loading-place:bug' && sound(p);
    check('loading-place: an item played to its end, picked again from the queue and failing to load: reported at 0:00, not at the place it was first opened at', meanwhile(failed).length > 1 && meanwhile(failed).every(r => /^(start|progress) 0 failed$/.test(r)) && failed.stopped() === LEFT, `${meanwhile(failed).join()} ${failed.told()}`);
    check('loading-place: a film played to its end, picked again from the queue and stopped while it loads: no position and failed, not put back at its old place', again(t, `${2 * FIVE_MINUTES},0`), t.told());
    check('loading-place: ...the plays numbered: the same', again(numbered, `${2 * FIVE_MINUTES},0`), numbered.told());
    check('loading-place: ...left halfway by Next instead: the same', again(halfway, FIVE_MINUTES + 200000000), halfway.told());
    check('loading-place: ...a film with no saved place, opened at its beginning and left by Next: the same, counted, nothing judged', fresh.stopped() === `0,200000000,${LEFT}` && appliedCount(fresh.w, 'loading-place') === 1 && !checksOf(fresh) && sound(fresh), fresh.told());
    check('loading-place: ...playing again from the queue, its quality changed, another film picked while the new stream loads: stopped where it was', changed.stopped() === `${FIVE_MINUTES},${2 * FIVE_MINUTES},0,${FIVE_MINUTES}` && appliedCount(changed.w, 'loading-place') === 1 && checksOf(changed) === 'loading-place:bug' && sound(changed), changed.told());
});
test('loading-place', async check => {
    // With stream-position: a resumed film's first part there, then two changes, the second as the first one's stream
    // loads. stream-position reads where Jellyfin is, in a state loading-place has marked failed too.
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
test('loading-place', async check => {
    // Jellyfin Desktop's players answer a play as mpv is asked to load, before they say 'playing' (jellyfin-desktop,
    // native/mpvVideoPlayer.js, setCurrentSrc): Jellyfin reports the start, and progress, while the file still loads.
    // Each is at the saved place the film was opened at, never with no position (the fix's header says why). left:
    // stopped there, the stop is failed at that place too, and counted. bare: the page has no place for the film;
    // begun: it has one, but the film was opened at its beginning (DogEar takes a start past 10 seconds as a book
    // already resumed, PlaybackMonitor.cs). Those are at the 0:00 Jellyfin read, and the stop isn't counted: the
    // progress report has taken the place. Once the player says 'playing', the reports are Jellyfin's own.
    const early = t => { t.video.id = 'mpvvideoplayer'; const play = t.video.play; t.video.play = function () { play.apply(this, arguments).catch(() => {}); return t.w.Promise.resolve(); }; };
    const at = (f, opts) => loadingAt(f, Object.assign({ parts: early }, opts));
    const [on, off, left, bare, begun] = await Promise.all([at('f=loading-place'), at('f='), at('f=loading-place'), at('f=loading-place', { saved: 0 }), at('f=loading-place', { start: 0 })]);
    for (const t of [on, off, left, bare, begun]) {
        await until(() => /second$/.test(t.startedItems()), 30000); await followed();
        t.pm.progress(); await followed();
        t.before = Array.from(new Set(meanwhile(t))).join(); // each report, once
    }
    for (const t of [on, off]) {
        t.media.honorFragment = true; t.media.metadata(t.el, 600); await followed(); t.media.advance(t.el, 10);
        t.pm.progress(); await followed();
        t.after = meanwhile(t).pop();
    }
    for (const t of [left, bare, begun]) { await t.pm.stop(); await followed(); }
    check('loading-place: a player that answers its play before it plays: the start and the progress reported meanwhile at the saved place it was opened at, never with no position', on.before === `start ${AT_PAGE},progress ${AT_PAGE}` && untold(on), `${on.before} ${on.told()}`);
    check('loading-place: ...off: both at 0:00 (the server keeps a progress report\'s)', off.before === 'start 0,progress 0', off.before);
    check('loading-place: ...once it plays: where the player is, nothing counted', on.after === `progress ${FIVE_MINUTES + 100000000}` && on.after === off.after && untold(on), `on ${on.after} off ${off.after}`);
    check('loading-place: ...stopped before it plays: failed, at that place, counted once', placeKept(left, '', AT_PAGE), `${left.before} ${left.told()}`);
    check('loading-place: ...the page with no place for it: each at the 0:00 Jellyfin read, the stop failed and not counted', bare.before === 'start 0 failed,progress 0 failed' && bare.stopped() === '0 failed' && untold(bare), `${bare.before} ${bare.told()}`);
    check('loading-place: ...opened at its beginning, with a place saved: the same, the start at 0:00 for DogEar to resume a book', begun.before === 'start 0 failed,progress 0 failed' && begun.stopped() === '0 failed' && untold(begun), `${begun.before} ${begun.told()}`);
});
test('loading-place', async check => {
    // A file that fails to load: Jellyfin reports its play as started all the same (playbackmanager.js v12.4
    // 2774-2782), and progress reports follow before the stop, which comes as its retry fails too. Those are at the
    // saved place the film was opened at, the stop with no position. begun: opened at its beginning, so those are at
    // 0:00, which the server keeps: the stop isn't counted as a place kept.
    const [failed, begun, off] = await Promise.all([loadingAt('f=loading-place'), loadingAt('f=loading-place', { start: 0 }), loadingAt('f=')]);
    for (const t of [failed, begun, off]) { await t.fails(); }
    check('loading-place: a file failing to load: the start and progress reported before its stop at the saved place it was opened at, the stop with no position, counted once', meanwhile(failed).join() === `start ${AT_PAGE},progress ${AT_PAGE},progress ${AT_PAGE}` && placeKept(failed), `${meanwhile(failed).join()} ${failed.told()}`);
    check('loading-place: ...opened at its beginning: those at 0:00, the stop failed and not counted', meanwhile(begun).join() === 'start 0 failed,progress 0 failed,progress 0 failed' && begun.stopped() === LEFT && untold(begun), `${meanwhile(begun).join()} ${begun.told()}`);
    check('loading-place: ...off: each at 0:00, which the server keeps', meanwhile(off).join() === 'start 0,progress 0,progress 0' && off.stopped() === '0', `${meanwhile(off).join()} ${off.told()}`);
});
test('loading-place', async check => {
    // A film resumed again from its page: the item has the new press's playOptions from then on (playbackmanager.js
    // v12.4 2353), while Jellyfin measures the bitrate for it and the first press's stream says 'playing'. buffering:
    // that stream played before, and says so again; loading: it says so for the first time. The new press's file fails:
    // its opening hasn't played, so what is reported of it is at its saved place.
    const [buffering, loading] = await Promise.all([1, 2].map(() => loadingAt('f=loading-place')));
    await buffering.begin(); await buffering.resumedAgain(); buffering.w.Events.trigger(buffering.video, 'playing');
    await loading.resumedAgain(); await loading.begin();
    for (const t of [buffering, loading]) { await t.letOn(); t.pm.reports.length = 0; await t.fails(); }
    const kept = t => meanwhile(t).join() === `start ${AT_PAGE},progress ${AT_PAGE},progress ${AT_PAGE}` && placeKept(t);
    check('loading-place: a film resumed again while it plays, buffering meanwhile, the new press\'s file failing: reported at the saved place, counted once', kept(buffering), `${meanwhile(buffering).join()} ${buffering.told()}`);
    check('loading-place: ...resumed again while it loads, playing meanwhile: the same', kept(loading), `${meanwhile(loading).join()} ${loading.told()}`);
});
test('loading-place', async check => {
    // The video player's first film, that player there before the fixes: played, then picked again from its queue, and
    // failing to load. Its play wasn't wrapped, but its opening has played all the same.
    const t = await loadingAt('f=loading-place', { overSong: true }), item = t.pm.streamInfos[1].item;
    await t.begin(); t.media.advance(t.element(), 20);
    t.pm.setCurrentPlaylistItem(item.PlaylistItemId); await until(() => t.pm.held('playbackInfo') > 0, 30000);
    await t.loads(); t.pm.reports.length = 0; await t.fails();
    check('loading-place: a player\'s first film, played and picked again from its queue, failing to load: reported at 0:00, not at the place it was first opened at', meanwhile(t).length > 1 && meanwhile(t).every(r => /^(start|progress) 0 failed$/.test(r)) && t.stopped() === LEFT, `${meanwhile(t).join()} ${t.told()}`);
});
test('loading-place', async check => {
    // The start Jellyfin reports after a Stop for the load it ended, with next-stop off, which else keeps that play from
    // starting: read from a player torn down, with no position (NaN, sent as null). At the saved place the film was
    // opened at instead. No progress follows: the Stop has marked its stream ended (playbackmanager.js v12.4 3569,
    // 3784), so that place is reported once, not every 10 seconds.
    const [late, off] = await Promise.all(['f=loading-place', 'f='].map(f => loadingAt(f)));
    for (const t of [late, off]) { await t.pm.stop(); await followed(); await t.begin(); t.pm.progress(); await followed(); }
    check('loading-place: the start Jellyfin reports after a Stop for the load it ended: once, at the saved place it was opened at, the stop before it with no position', meanwhile(late).join() === `start ${AT_PAGE}` && placeKept(late), `${meanwhile(late).join()} ${late.told()}`);
    check('loading-place: ...off: with no position (Jellyfin\'s own), after a stop at 0:00', meanwhile(off).join() === 'start NaN' && off.stopped() === '0', `${meanwhile(off).join()} ${off.told()}`);
});
test('loading-place', async check => {
    // Players the page had before the fixes have their play wrapped at their first start only: the video player's
    // first film, opened at 5:00 over a song, is one it hasn't played all the same. Its file and Jellyfin's retries of
    // it fail: a Stop there would be for the song's player, still the current one (playbackmanager.js v12.4 3366).
    const t = await loadingAt('f=&c=loading-place', { overSong: true });
    await t.fails();
    check('loading-place: a player\'s first film, the player there before the fixes, failing to load: no position and failed, counted once, the bug', placeKept(t, 'loading-place:bug'), t.told());
});
test('loading-place', async check => {
    // Repeat one: a film resumed at 5:00 plays to its end, and Jellyfin plays it again with the playOptions of its
    // opening (playbackmanager.js v12.4 3222). Stopped as it loads again.
    const t = await loadingAt('f=loading-place');
    await t.begin(); t.pm.setRepeatMode('RepeatOne'); await followed();
    const loads = t.pm.streamInfos.length;
    t.media.finish(t.element());
    await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.loads(); await until(() => t.pm.streamInfos.length > loads, 30000);
    await t.pm.stop(); await followed();
    check('loading-place: a film played to its end and played again by Repeat, stopped while it loads: no position and failed', new RegExp(`,${LEFT}$`).test(t.stopped()) && appliedCount(t.w, 'loading-place') === 1 && sound(t), t.told());
});
