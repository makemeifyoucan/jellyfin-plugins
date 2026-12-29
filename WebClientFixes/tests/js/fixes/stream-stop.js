// ================================================================ stream-stop (not reported)
'use strict';
const {
    appliedCount, appliedDetails, AT_826, audioTrack, checks, checksOf, elementTurns, modeOf, speedChanges, streamStops,
    test, throws, turns, until, wait
} = require('../shared');

// A change of stream stopped inside its play's wait (opts.wait), its element (out) taken out of the page, and the next
// item begun, in its own wait; all through hls.js. outIs(): what has become of that element.
async function stoppedInTheWait(opts) {
    const t = await streamStops(['stream-stop'], Object.assign({ hls: true, wait: true }, opts));
    await t.change();
    await t.info();
    await t.encodings();
    await t.stop();
    await t.next();
    const out = t.elem;
    return Object.assign(t, { out, outIs: () => [out.paused && 'paused', out.muted && 'muted', !out.getAttribute('src') && 'emptied'].filter(Boolean).join() });
}
// Stopped as any stop is: one playbackstop, one stop report at pos, the queue cleared, nothing current, no video.
const stoppedAt = (t, pos) => t.stops() === 1 && t.stopped().join() === String(pos) && !t.queue() && !t.pm._currentPlayer && !t.playing() && !t.videos();
test('stream-stop', async check => {
    // Stop while stopActiveEncodings is on its way (the change's play still to come).
    const t = await streamStops(['stream-stop']);
    await t.change();
    await t.info();
    await t.stop();
    check('stream-stop: a stop during the stopActiveEncodings wait: set aside by Jellyfin (as 12.4 does), then Jellyfin\'s own within that \'stopped\': one report at 8:26, playbackstop, the queue cleared', stoppedAt(t, 5060000000) && !t.player.isChangingStream, `${t.stops()} ${t.stopped()} ${t.videos()}`);
    check('stream-stop: counted', appliedDetails(t.w, 'stream-stop').join() === 'carried out a Stop Jellyfin set aside during a stream change', appliedDetails(t.w, 'stream-stop').join());
    await t.encodings();
    check('stream-stop: ...the change then left over: its new stream not started, nothing reported after the stop (counted too)', !t.loaded() && stoppedAt(t, 5060000000) && !t.answered() && appliedCount(t.w, 'stream-stop') === 2 && appliedDetails(t.w, 'stream-stop')[1] === 'kept a stream change from playing after the player stopped', `${t.loaded()} ${t.stops()} ${t.stopped()} ${t.videos()}`);
    await wait(50);
    check('stream-stop: ...and that once', t.stops() === 1 && t.stopped().length === 1 && appliedCount(t.w, 'stream-stop') === 2);
});
test('stream-stop', async check => {
    // Another plugin's listener reads the player's state as Jellyfin lets go of it, its stream gone.
    const t = await streamStops(['stream-stop']), read = [];
    t.w.Events.on(t.pm, 'playerchange', (e, now) => {
        if (!now) { try { read.push(!!t.pm.getPlayerState(t.player)); } catch (error) { read.push(error.message); } }
    });
    await t.change(); await t.info(); await t.encodings();
    await t.stop();
    check('stream-stop: the player\'s state read as it is let go of', read.join() === 'true' && t.stops() === 1, read.join() + ' ' + t.stops());
});
test('stream-stop', async check => {
    // The quality changed, then a seek to 20 s on once the new stream has its first part (not playing yet), and a Stop:
    // where Jellyfin has the player, not where the new stream started.
    const t = await streamStops(['stream-stop']);
    await t.change(); await t.info(); await t.encodings();
    t.loading().forEach(v => t.media.metadata(v, 600, true)); await elementTurns();
    const waits = t.player.isChangingStream;
    await t.change(() => t.pm.seek(AT_826 + 200000000)); await elementTurns();
    await t.stop();
    check('stream-stop: a seek while the new stream loads, then a Stop: at the place sought', waits === true && t.stopped().join() === String(AT_826 + 200000000) && appliedCount(t.w, 'stream-stop') === 1, `waits ${waits} stopped at ${t.stopped()} counted ${appliedCount(t.w, 'stream-stop')}`);
});
test('stream-stop', async check => {
    // A fix failing after it has handed a play on (onPlay; here stream-stop marking the reload on a player that
    // refuses it): the play goes on as Jellyfin's, its answer Jellyfin's own, nothing thrown, the failure listed.
    const t = await streamStops(['stream-stop']);
    Object.defineProperty(t.player, '__wcfReload', { get: () => null, set: v => { if (v) { throw new Error('no reload'); } }, configurable: true });
    await t.change();
    await t.info();
    await t.encodings();
    await t.plays();
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: the fix failing after the change\'s play went on: it plays, no error from Jellyfin\'s play, the failure listed', t.loaded() === 1 && t.errors() === 0 && t.answered() === 1 && failed.includes('could not hook a player\'s play: no reload'), t.loaded() + ' ' + t.errors() + ' ' + t.progress().join() + ' ' + failed.join(' | '));
});
test('stream-stop', async check => {
    // A fix's playback event listener failing (here stream-stop's playbackstop, with a player that can't be read):
    // Jellyfin's listeners after it still hear the event, nothing thrown into the code that fired it, the failure
    // listed (jellyfin-web's trigger runs the listeners without a try).
    const t = await streamStops(['stream-stop']);
    let heard = 0;
    t.ev.on(t.pm, 'playbackstop', () => { heard++; });
    const threw = throws(() => t.ev.trigger(t.pm, 'playbackstop', [{ get player() { throw new Error('no player'); } }]));
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: its playbackstop listener failing: the listeners after it still run, nothing thrown, the failure listed', !threw && heard === 1 && failed.includes('could not hook a listener of playbackstop: no player'), threw + ' ' + heard + ' ' + failed.join(' | '));
});
test('stream-stop', async check => {
    // The player failing to be torn down after a stop, as an abandoned load plays after all: nothing for Jellyfin,
    // which has stopped (no error from the play), the failure listed.
    const t = await streamStops(['stream-stop'], { early: true });
    await t.change();
    await t.info();
    await t.encodings();
    await t.stop();
    t.player.destroy = () => { throw new Error('no destroy'); };
    await t.plays();
    await wait(20);
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: the player failing to be torn down after the stop: no error for Jellyfin, the failure listed', t.errors() === 0 && failed.includes('could not hook a player\'s play: no destroy'), t.errors() + ' ' + failed.join(' | '));
});
test('stream-stop', async check => {
    // A converted song, stopped as its change's play has just been handed the stream, on a TV (no fade-out to wait
    // for the load in): the load carries on, and its hls.js, made after the stop, plays the song in the audio
    // player's one element, which stays in the page. Torn down with it.
    const t = await streamStops(['stream-stop'], { song: true, hls: true, tv: true, early: true });
    const had = t.hlsMade();
    await t.change(); await t.info(); await t.encodings(); await t.stop();
    await until(() => t.hlsMade() > had, 30000);
    const loading = t.hlsLoading();
    await t.plays(); await wait(20);
    check('stream-stop: a converted song whose hls.js comes after the stop: ended with the load, nothing heard', t.stops() === 1 && loading === 1 && t.hlsLoading() === 0 && !t.player._hlsPlayer && !t.playing() && !t.answered(),
        `${t.stops()} ${loading} ${t.hlsLoading()} ${!!t.player._hlsPlayer} ${t.playing()} ${t.answered()}`);
});
test('stream-stop', async check => {
    // The fix failing as it judges the user's 'stopped' (here the player's mark for a reload unreadable), Jellyfin
    // having had it: the stop as Jellyfin left it (set aside: no playbackstop, the flag still set, the queue kept),
    // nothing thrown into the stop, the failure listed.
    const t = await streamStops(['stream-stop']);
    await t.change();
    await t.info();
    Object.defineProperty(t.player, '__wcfReload', { get: () => { throw new Error('no reload'); }, set: () => {}, configurable: true });
    let threw = null;
    try { await t.stop(); } catch (e) { threw = e; }
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: the fix failing on the user\'s \'stopped\': set aside as Jellyfin left it, nothing thrown, the failure listed', !threw && t.stops() === 0 && t.player.isChangingStream === true && t.queue() === 1 && !appliedCount(t.w, 'stream-stop') && failed.includes('could not hook a stop after its listeners: no reload'), threw + ' ' + t.stops() + ' ' + t.player.isChangingStream + ' ' + failed.join(' | '));
});
test('stream-stop', async check => {
    // A listener of Jellyfin's failing as the fix hands the user's 'stopped' to Jellyfin again: the stop carried out
    // and counted, nothing thrown into the stop, and Jellyfin's error not listed as the fix's.
    const t = await streamStops(['stream-stop']);
    await t.change();
    await t.info();
    t.ev.on(t.player, 'stopped', () => { if (t.player.isChangingStream === false) { throw new Error('a listener failed'); } });
    let threw = null;
    try { await t.stop(); } catch (e) { threw = e; }
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: a listener of Jellyfin\'s failing on the \'stopped\' handed on again: carried out and counted, nothing thrown, nothing listed', !threw && t.stops() === 1 && appliedCount(t.w, 'stream-stop') === 1 && !failed.length, threw + ' ' + t.stops() + ' ' + appliedCount(t.w, 'stream-stop') + ' ' + failed.join(' | '));
});
test('stream-stop', async check => {
    // Stop while the change's play loads its new stream: the load the stop empties resolves (a plain source), or
    // never settles (hls.js destroyed), or carries on and plays on the element taken away (its source still to set).
    const runs = await Promise.all([{}, { hls: true }, { early: true }].map(opts => streamStops(['stream-stop'], opts)));
    const hls = runs[1], had = hls.hlsMade();
    for (const t of runs) {
        await t.change();
        await t.info();
        await t.encodings();
    }
    await until(() => hls.hlsMade() > had, 30000); // the player loads hls.js a timer after it is handed the stream
    const loadingHls = hls.hlsLoading();
    await Promise.all(runs.map(t => t.stop()));
    check('stream-stop: a stop while the new stream loads: Jellyfin\'s own stop runs, once, its report at where the new stream starts (8:26; Jellyfin reads 0:00 then)', runs.every(t => stoppedAt(t, 5060000000) && !t.player.isChangingStream) &&
        loadingHls === 1 && hls.hlsLoading() === 0, runs.map(t => `${t.stops()} ${t.stopped()} ${t.videos()} ${t.player.isChangingStream}`).join(' | ') + ` ${had} ${loadingHls} ${hls.hlsLoading()}`);
    // The load's answer withheld (Jellyfin has stopped): no progress report from Jellyfin's handler on it.
    check('stream-stop: ...the load\'s answer withheld: no progress reported', runs.every(t => !t.answered() && !t.errors()), runs.map(t => t.progress().join()).join(' | '));
    const early = runs[2], destroyed = early.destroyed();
    await early.plays(); // the load on the element taken away plays after all
    // The destroy finds no element on the player any more (htmlVideoPlayer/plugin.js v12.4 963-1006): the fix
    // silences the one the stop took out of the page (left() is 0).
    check('stream-stop: a load that plays after all, on the player stopped meanwhile: the player\'s destroy called, nothing in the page plays, the element taken out of it silenced', early.destroyed() === destroyed + 1 && !early.playing() && early.left() === 0 && early.stops() === 1 && !early.answered() && !early.errors() && !early.w.__webClientFixes.failed.length,
        `${early.destroyed()} ${early.playing()} ${early.left()}`);
    check('stream-stop: counted once each', runs.every(t => appliedDetails(t.w, 'stream-stop').join() === 'carried out a Stop Jellyfin set aside while a stream change loaded'), runs.map(t => appliedDetails(t.w, 'stream-stop').join()).join(' | '));
});
test('stream-stop', async check => {
    // The same, its load failing after the stop (its source refused, on the element taken away: hls.js, destroyed,
    // reports nothing more), or playing after all once the player has begun the next item.
    const runs = await Promise.all([{ early: true }, { early: true }].map(opts => streamStops(['stream-stop'], opts)));
    const [failing, later] = runs;
    for (const t of runs) {
        await t.change();
        await t.info();
        await t.encodings();
        await t.stop();
    }
    await failing.fails();
    await wait(20);
    check('stream-stop: a load failing after the stop: Jellyfin not told (no playback error after a Stop)', !failing.errors() && stoppedAt(failing, 5060000000), `${failing.errors()}`);
    await later.next();
    const destroyed = later.destroyed();
    await later.plays(); // the abandoned load plays after all, on the element taken away, and the next item's
    check('stream-stop: a load playing after all once the next item has begun: that item left playing, the element taken out of the page silenced', later.destroyed() === destroyed && later.videos() === 1 && later.playing() && later.left() === 0 && appliedCount(later.w, 'stream-stop') === 1, `${later.destroyed() - destroyed} ${later.videos()} ${later.playing()} ${later.left()}`);
});
test('stream-stop', async check => {
    // The ended load's own hls.js, made after the stop and feeding the element out of the page, the next item begun
    // (so the player's destroy isn't called): destroyed and taken off the player; and one whose destroy throws
    // (hls.js's can: jellyfin-web guards the call, htmlMediaHelper.js v12.4 234-245): the element silenced and
    // emptied all the same.
    const runs = await Promise.all([1, 2].map(() => stoppedInTheWait()));
    const [fine, throwing] = runs, calls = [];
    for (const t of runs) {
        await t.go(0);
        const hls = t.player._hlsPlayer, destroy = hls.destroy;
        t.made = hls.media === t.out;
        hls.destroy = function () { calls.push(t === fine ? 'fine' : 'throwing'); if (t === throwing) { throw new Error('hls.js failing'); } return destroy.call(this); };
        await t.plays(); // the ended load
        t.off = t.player._hlsPlayer === null && t.outIs() === 'paused,muted,emptied';
        await t.go(1);
        await t.plays(); // the next item's
    }
    check('stream-stop: the ended load\'s hls.js, feeding the element out of the page: destroyed and off the player, the element silenced and emptied, the next item playing', calls.join() === 'fine,throwing' && runs.every(t => t.made && t.off && t.left() === 0 && t.playing() && t.videos() === 1), `${calls} ${runs.map(t => `${t.made} ${t.off} ${t.left()} ${t.playing()} ${t.videos()}`).join(' | ')}`);
    check('stream-stop: ...its destroy throwing: listed, the element silenced and emptied all the same', !fine.w.__webClientFixes.failed.length && throwing.w.__webClientFixes.failed.length === 1, `${fine.w.__webClientFixes.failed} | ${throwing.w.__webClientFixes.failed}`);
});
test('stream-stop', async check => {
    // Both plays past the player's destroyHlsPlayer (plugin.js v12.4 605) before either has its hls.js (both waiting
    // on the first download of it; seen live on 12.4): the ended load's is made first, and the next item's takes its
    // place on the player (582). It was handed to the player on the way, so it is found: destroyed, its element
    // emptied, the next item's left the player's.
    const t = await stoppedInTheWait();
    await t.go(0, 1);
    const [old, own] = t.Hls.instances.slice(-2), made = old.media === t.out && own.media === t.doc.querySelector('video') && t.player._hlsPlayer === own;
    await t.plays();
    check('stream-stop: the ended load\'s hls.js replaced on the player by the next item\'s: found all the same and destroyed, its element emptied; the next item\'s hls.js left the player\'s, playing',
        made && old.destroyed && t.outIs() === 'paused,muted,emptied' && t.player._hlsPlayer === own && !own.destroyed && t.left() === 0 && t.playing() && !t.w.__webClientFixes.failed.length,
        `${made} ${old.destroyed} ${t.outIs()} ${t.player._hlsPlayer === own} ${own.destroyed} ${t.left()} ${t.playing()} ${t.w.__webClientFixes.failed}`);
});
test('stream-stop', async check => {
    // The same where the fix can't follow the player's _hlsPlayer (here a property that can't be redefined): the ended
    // load's hls.js isn't found, and the next item's is left alone. An error on the element would have the next
    // item's hls.js recover (handleHlsJsMediaError, htmlMediaHelper.js v12.4 79-95): so the element, its source a
    // blob: address, is paused and muted but not emptied under its hls.js, and the player's own error listener,
    // which playWithPromise puts on it once it plays (211-213), is taken off. The error here: decoding (3).
    const t = await stoppedInTheWait({ parts: player => { Object.defineProperty(player, '_hlsPlayer', { value: null, writable: true, configurable: false }); } });
    await t.go(0, 1);
    const [old, own] = t.Hls.instances.slice(-2), made = old.media === t.out && t.player._hlsPlayer === own;
    await t.plays();
    t.media.fail(t.out, 3);
    await elementTurns();
    const failed = t.w.__webClientFixes.failed;
    check('stream-stop: the ended load\'s hls.js not found: the element paused and muted, the player\'s error listener off it, not emptied under it; the next item\'s hls.js left, playing',
        made && t.outIs() === 'paused,muted' && !t.out.autoplay && t.player._hlsPlayer === own && !own.destroyed && t.left() === 0 && t.playing() && !own.calls.length && failed.length === 1,
        `${made} ${own.calls} ${t.outIs()} ${t.out.autoplay} ${own.destroyed} ${t.left()} ${t.playing()} ${failed}`);
});
test('stream-stop', async check => {
    // The next item already playing as the ended load goes on: Jellyfin's own destroyHlsPlayer (plugin.js v12.4 605)
    // ends the next item's hls.js before the fix can act, and that item stops (a limit). The ended load is silenced
    // all the same, its hls.js destroyed and off the player: none is left running.
    const t = await stoppedInTheWait();
    await t.go(1);
    await t.plays();
    const own = t.player._hlsPlayer, before = t.playing();
    await t.go(0);
    const cut = own.destroyed && t.player._hlsPlayer.media === t.out;
    await t.plays();
    check('stream-stop: the ended load going on over the next item (Jellyfin ends that item\'s hls.js): silenced, no hls.js left running', before && cut && !t.playing() && t.hlsLoading() === 0 && t.player._hlsPlayer === null && t.outIs() === 'paused,muted,emptied' && t.left() === 0 && !t.w.__webClientFixes.failed.length,
        `${before} ${cut} ${t.playing()} ${t.hlsLoading()} ${t.player._hlsPlayer} ${t.outIs()} ${t.left()} ${t.w.__webClientFixes.failed}`);
});
test('stream-stop', async check => {
    // Another plugin's player that playbackManager drives the same way (a stream change with isChangingStream): Stop
    // during its change is left to Jellyfin as it is (12.4 sets it aside; that plugin handles it for itself): its play
    // isn't wrapped, nothing is carried out, kept from playing, counted or judged.
    const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop'].map(f => streamStops(f, { other: true })));
    for (const t of runs) {
        await t.change();
        await t.info();
        await t.stop();
    }
    check('stream-stop: another plugin\'s player stopped during a change: its play not wrapped', runs.every(t => t.player.play === t.ownPlay && !t.player.__wcfStop));
    check('stream-stop: ...the stop set aside by Jellyfin, as 12.4 does: not carried out here', runs.every(t => !t.stops() && !t.stopped().length && t.pm._currentPlayer === t.player && t.player.isChangingStream === true && !appliedCount(t.w, 'stream-stop')), runs.map(t => `${t.stops()} ${t.stopped()} ${t.player.isChangingStream}`).join(' | '));
    for (const t of runs) { await t.encodings(); }
    check('stream-stop: ...the change then going on into Jellyfin\'s play, not kept from it; nothing counted or told', runs.every(t => t.loaded() === 1 && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length), runs.map(t => `${t.loaded()} ${checks(t.posts)}`).join(' | '));
});
test('stream-stop', async check => {
    // Off: 12.4 as it is.
    const runs = await Promise.all([1, 2].map(() => streamStops([])));
    const [waiting, loading] = runs;
    await waiting.change();
    await waiting.info();
    await waiting.stop();
    await waiting.encodings();
    await waiting.plays();
    await loading.change();
    await loading.info();
    await loading.encodings();
    await loading.stop();
    check('stream-stop: off, stopped during the stopActiveEncodings wait: the new stream plays in a new video, no stop reported (the bug the fix is for)', waiting.playing() && waiting.videos() === 1 && !waiting.stops() && !waiting.stopped().length && waiting.pm._currentPlayer === waiting.player && waiting.queue() === 1, `${waiting.playing()} ${waiting.videos()} ${waiting.stops()} ${waiting.stopped()} ${waiting.queue()}`);
    check('stream-stop: off, stopped while it loads: nothing plays, yet playbackManager still has it, no stop reported', !loading.playing() && !loading.videos() && !loading.stops() && loading.pm._currentPlayer === loading.player && loading.queue() === 1);
    check('stream-stop: off: the player\'s play untouched', runs.every(t => t.player.play === t.ownPlay && !appliedCount(t.w, 'stream-stop')));
});
test('stream-stop', async check => {
    // Checking: 12.4 and a Jellyfin that stops during a change (onPlaybackStopped doesn't wait for it), each stopped
    // during the stopActiveEncodings wait and while the new stream loads.
    const runs = await Promise.all([{}, {}, { handles: true }, { handles: true }].map(opts => streamStops('f=&c=stream-stop', opts)));
    const [waiting, loading, handlesWaiting, handlesLoading] = runs;
    for (const t of runs) {
        await t.change();
        await t.info();
    }
    await waiting.stop();
    check('stream-stop check: a stop set aside during the stopActiveEncodings wait: the bug at once, and stopped', checksOf(waiting) === 'stream-stop:bug' && stoppedAt(waiting, 5060000000), checksOf(waiting));
    await handlesWaiting.stop();
    for (const t of [loading, handlesLoading]) {
        await t.encodings();
        await t.stop();
    }
    await waiting.encodings();
    await handlesWaiting.encodings();
    check('stream-stop check: 12.4: the bug (the change left over after the stop counted, not told again), and stopped', [waiting, loading].every(t => checksOf(t) === 'stream-stop:bug' && stoppedAt(t, 5060000000)), [waiting, loading].map(t => checksOf(t) + ' ' + t.stops()).join(' | '));
    check('stream-stop check: a Jellyfin stopping during a change, at either moment: a clean pass, nothing done', [handlesWaiting, handlesLoading].every(t => checksOf(t) === 'stream-stop:clean' && t.stops() === 1 && !appliedCount(t.w, 'stream-stop')), [handlesWaiting, handlesLoading].map(t => checksOf(t)).join(' | '));
});
test('stream-stop', async check => {
    const runs = await Promise.all([{}, { handles: true }].map(opts => streamStops('f=&w=stream-stop', opts)));
    for (const t of runs) {
        await t.change();
        await t.info();
        await t.stop();
        await t.encodings();
    }
    const [buggy, fixed] = runs;
    check('stream-stop watch: 12.4: the bug reported, the fix back on, and stopped', checksOf(buggy) === 'stream-stop:bug' && modeOf(buggy.w, 'stream-stop') === 'fix' && stoppedAt(buggy, 5060000000), checksOf(buggy));
    check('stream-stop watch: a Jellyfin without the bug: nothing reported, still watching, stopped by Jellyfin', !fixed.posts.length && modeOf(fixed.w, 'stream-stop') === 'watch' && fixed.stops() === 1 && !appliedCount(fixed.w, 'stream-stop'));
});
test('stream-stop', async check => {
    // A change with no stop, a stop with no change, and the player's own 'stopped' during a change (not the user's).
    const runs = await Promise.all([1, 2, 3].map(() => streamStops('f=&c=stream-stop')));
    const [change, plain, own] = runs;
    await change.change();
    await change.info();
    await change.encodings();
    await change.plays();
    check('stream-stop: a change with no stop: its new stream plays, Jellyfin\'s handler runs on its play (progress reported)', change.playing() && change.loaded() === 1 && !change.player.isChangingStream && change.answered() === 1 && change.pm._currentPlayer === change.player && !change.stops(), `${change.playing()} ${change.loaded()} ${change.progress()} ${change.stops()}`);
    await plain.stop();
    check('stream-stop: a stop with no change: Jellyfin\'s own, as it is', stoppedAt(plain, 5060000000));
    await own.change();
    await own.info();
    await own.encodings();
    own.ev.trigger(own.player, 'stopped', [{}]); // the player's own, as the old stream ends, say
    await wait(20);
    await own.plays();
    check('stream-stop: the player\'s own \'stopped\' during a change: left to Jellyfin, which plays the new stream', own.playing() && !own.stops() && own.pm._currentPlayer === own.player, `${own.playing()} ${own.stops()} ${own.loaded()}`);
    check('stream-stop: none of them counted or judged', runs.every(t => !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length));
});
test('stream-stop', async check => {
    // Stopped during the change's PlaybackInfo request, before Jellyfin sets its flag: Jellyfin stops, then the
    // change goes on, its new stream into the stopped player.
    const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f='].map(f => streamStops(f)));
    const [on, checking, off] = runs;
    for (const t of runs) {
        await t.change();
        await t.stop();
        await t.info();
    }
    check('stream-stop: a stop during the change\'s PlaybackInfo request: Jellyfin\'s own stop (as 12.4 does)', runs.every(t => t.stops() === 1 && t.stopped().join() === '5060000000'));
    await off.plays();
    check('stream-stop: off: the change then plays its new stream in a new video, and Jellyfin reports the item playing again', off.playing() && off.videos() === 1 && off.answered() === 1, `${off.playing()} ${off.videos()} ${off.progress()} ${off.loaded()}`);
    check('stream-stop: on: the change left over isn\'t started, nothing reported after the stop', [on, checking].every(t => !t.loaded() && !t.videos() && !t.answered() && appliedCount(t.w, 'stream-stop') === 1));
    check('stream-stop check: that is the bug', checksOf(checking) === 'stream-stop:bug' && !checks(on.posts).length);
    // The next item on that player: played as Jellyfin plays it, and its own changes too.
    await on.next();
    await on.plays();
    await on.change();
    await on.info();
    await on.encodings();
    await on.plays();
    const last = on.handed[on.handed.length - 1];
    check('stream-stop: the next item, and a change in it: played', on.playing() && on.loaded() === 2 && on.answered() === 1 && last.item.Id === 'film2' && last.resetSubtitleOffset === false && last.started && appliedCount(on.w, 'stream-stop') === 1, `${on.loaded()} ${on.answered()}`);
});
test('stream-stop', async check => {
    // The audio player fading out (12.4's htmlAudioPlayer): its 'stopped' comes as its stop settles, the change's
    // play having begun during the fade.
    const t = await streamStops(['stream-stop'], { song: true });
    await t.change();
    await t.info();
    await t.stop();
    await t.encodings(); // the change's play, as it fades out
    const during = `${t.stops()} ${t.player._isFadingOut}`;
    await until(() => t.stops(), 30000);
    await wait(20);
    check('stream-stop: the audio player\'s fade: its \'stopped\' after the change\'s play began: stopped, once', t.stops() === 1 && t.stopped().join() === '5060000000' && !t.pm._currentPlayer && appliedCount(t.w, 'stream-stop') === 1 && during === '0 true', `${t.stops()} ${t.stopped()} ${during} ${appliedDetails(t.w, 'stream-stop')}`);
});
test('stream-stop', async check => {
    // With stream-position and stream-speed, which wrap playbackManager's changes, the player's currentTime and (the
    // video player's) play: the three share the play's wrapper, each doing its part (speedChanges, in stream-speed's
    // tests).
    const t = await speedChanges(['stream-position', 'stream-speed', 'stream-stop']);
    await t.changes();
    await audioTrack(t); // during the reload: stream-position answers 8:26
    await t.plays();
    await t.reload(); // the second change's
    await t.plays();
    check('stream-stop with stream-position and stream-speed: both changes at 8:26, each reload playing at 1.5x', t.reads().join() === '5060000000,5060000000' && t.rate() === 1.5 && t.sets.join() === '1.5,1.5' && appliedCount(t.w, 'stream-position') === 1 && appliedCount(t.w, 'stream-speed') === 2 && !appliedCount(t.w, 'stream-stop'), t.reads().join() + ' ' + t.sets.join());
    const wrapped = t.player.play;
    t.w.Events.trigger(t.pm, 'playbackstart', [t.player, {}]);
    check('stream-stop with stream-speed: one wrapper on the player\'s play, put there once', wrapped === t.player.play && wrapped !== t.ownPlay);
    t.w.close();
    // And a stop while a reload loads, all three on.
    const u = await streamStops(['stream-position', 'stream-speed', 'stream-stop']);
    await u.change();
    await u.info();
    await u.encodings();
    await u.stop();
    check('stream-stop with stream-position and stream-speed: a stop while the new stream loads: stopped, once', stoppedAt(u, 5060000000) && appliedCount(u.w, 'stream-stop') === 1);
});
test('stream-stop', async check => {
    // stream-speed and stream-stop both wrapping the video player's play, at 1.5x: a change that plays, then one
    // stopped while it loads.
    const t = await streamStops(['stream-speed', 'stream-stop'], { speed: '1.5' });
    const wrapped = t.player.play;
    t.ev.trigger(t.pm, 'playbackstart', [t.player]); // as for the next item
    check('stream-stop with stream-speed: each fix\'s wrapper on the player\'s play, put there once', t.player.__wcfSpeed && t.player.__wcfStop && wrapped === t.player.play && wrapped !== t.ownPlay);
    await t.change();
    await t.info();
    await t.encodings();
    await t.plays();
    await wait(20);
    check('stream-stop with stream-speed: a change that plays: 1.5x again, Jellyfin answered (progress reported), no stop', t.player.getPlaybackRate() === 1.5 && t.sets.join() === '1.5' && t.answered() === 1 && !t.stops() && appliedCount(t.w, 'stream-speed') === 1 && !appliedCount(t.w, 'stream-stop'), `${t.sets} ${t.progress()}`);
    await t.change();
    await t.info();
    await t.encodings();
    await t.stop();
    await wait(20);
    check('stream-stop with stream-speed: the next stopped while it loads: stopped, once, at 8:26, no speed set on the player torn down', stoppedAt(t, 5060000000) && appliedCount(t.w, 'stream-stop') === 1 && t.sets.join() === '1.5' && t.answered() === 1, `${t.stops()} ${t.stopped()} ${t.sets}`);
});
test('stream-stop', async check => {
    // A stop whose promise never settles, then the next item and a change in it, and the player's own 'stopped'
    // during that change (not the user's: left to Jellyfin). Two such stops:
    // - cut: 12.4's audio player, its fade cut short by the next item's stop, whose 'stopped' Jellyfin doesn't hear
    //   (onPlaybackChanging unbinds it): no playbackstop before the next item's;
    // - heard: a video player whose stop fires its 'stopped', which Jellyfin hears, and answers nothing (a stand-in).
    const run = async (opts, before) => {
        const t = await streamStops('f=&c=stream-stop', opts), settled = [];
        t.pm.stop(t.player).then(() => settled.push(1), () => settled.push(1));
        await turns();
        const stopped = t.stops();
        await t.next();
        await t.plays();
        await t.change();
        await t.info();
        await t.encodings();
        t.ev.trigger(t.player, 'stopped', [{}]);
        await wait(20);
        await t.plays();
        return { ok: !settled.length && stopped === before && t.playing() && t.stops() === 1 && t.pm._currentPlayer === t.player && t.answered() === 1 && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length,
            detail: `${settled.length} ${stopped} ${t.playing()} ${t.stops()} ${t.answered()} ${checks(t.posts)}` };
    };
    const [cut, heard] = await Promise.all([run({ song: true }, 0), run({ parts: player => {
        const stop = player.stop;
        player.stop = function () { stop.apply(this, arguments); return new Promise(() => {}); };
    } }, 1)]);
    check('stream-stop: after a stop that never settles, the player\'s own \'stopped\' during a change: left to Jellyfin, which plays the new stream', cut.ok && heard.ok, `${cut.detail} | ${heard.detail}`);
});

test('stream-stop', async check => {
    // Another item picked at once during a change, after a Stop during its PlaybackInfo request (which 12.4 handles)
    // or without one: the change goes on, its old item's stream reaching the player after the next item's first play.
    // Fixed and checked: not started, the next item left playing and the player's stream and flag as that item has
    // them (its own Stop then carried out by Jellyfin); off, the old item's stream plays over the next one.
    const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f=stream-stop', 'f='].map(f => streamStops(f)));
    const [stopped, asked, unstopped, off] = runs, own = new Map();
    const item = t => (t.pm.getPlayerState(t.player).NowPlayingItem || {}).Id;
    const tracks = t => `${t.player.audioStreamIndex} ${t.player.subtitleStreamIndex} ${t.player.maxStreamingBitrate}`;
    for (const t of runs) {
        // the film's other audio track (the next film's own is 1), or its subtitles to burn in (the next film's: none)
        await t.change(() => (t === asked || t === unstopped ? t.pm.setSubtitleStreamIndex(4) : t.pm.setAudioStreamIndex(2)));
        if (t !== unstopped) { await t.stop(); }
        await t.next();
        await t.plays();
        own.set(t, tracks(t)); // as onPlaybackStarted set them, from its media source
        await t.info();
        await t.encodings();
    }
    const fixed = [stopped, asked, unstopped];
    check('stream-stop: a change of the item before reaching the player after the next item\'s first play: not started, the next item left playing', fixed.every(t => t.loaded() === 1 && t.playing() && item(t) === 'film2'),
        fixed.map(t => `${t.loaded()} ${item(t)}`).join(' | '));
    check('stream-stop: ...with the next item\'s tracks and bitrate, not the ones the old change asked for', fixed.every(t => tracks(t) === own.get(t) && t.player.audioStreamIndex === 1 && t.player.subtitleStreamIndex === undefined) && tracks(off) !== own.get(off), fixed.concat(off).map(t => own.get(t) + ' > ' + tracks(t)).join(' | '));
    check('stream-stop: ...the player\'s flag cleared, counted once (after a Stop or without one)', fixed.every(t => t.player.isChangingStream === false && appliedCount(t.w, 'stream-stop') === 1) &&
        /item before/.test(appliedDetails(unstopped.w, 'stream-stop')[0]), fixed.map(t => `${t.player.isChangingStream} ${appliedCount(t.w, 'stream-stop')}`).join(' | '));
    check('stream-stop check: ...judged the bug', checksOf(asked) === 'stream-stop:bug', checksOf(asked));
    const stops = unstopped.stops(), reports = unstopped.stopped().length; // the item before had its own, as the next was picked
    await unstopped.stop();
    check('stream-stop: ...and the next item\'s own Stop then carried out by Jellyfin', unstopped.stops() === stops + 1 && unstopped.stopped().length === reports + 1, `${unstopped.stops()} ${unstopped.stopped()}`);
    check('stream-stop: off: the old item\'s stream plays over the next one, which Jellyfin then has as playing (the bug the fix is for)', off.loaded() === 2 && item(off) === 'film1', `${off.loaded()} ${item(off)}`);
});
test('stream-stop', async check => {
    // Another item picked for another player during a change (a song while a video's quality changes): Jellyfin stops
    // the video player itself (onPlaybackChanging, no Stop), then the change's answer comes. Fixed and checked: not
    // started, the player left stopped (no stream, the flag cleared); off, the old video plays over the song.
    const runs = await Promise.all(['f=stream-stop', 'f=&c=stream-stop', 'f='].map(f => streamStops(f)));
    const [fixed, asked, off] = runs;
    for (const t of runs) {
        await t.change();
        await t.elsewhere();
        await t.info();
    }
    check('stream-stop: a change reaching a player Jellyfin stopped for another player\'s item: not started, the player left without a stream, its flag cleared', [fixed, asked].every(t => !t.loaded() && !t.videos() && t.player.streamInfo === null && t.player.isChangingStream === false),
        [fixed, asked].map(t => `${t.loaded()} ${t.videos()} ${t.player.isChangingStream}`).join(' | '));
    check('stream-stop: ...counted, and judged the bug while checking', appliedDetails(fixed.w, 'stream-stop').join() === 'kept a stream change from playing after the player stopped' && checksOf(asked) === 'stream-stop:bug',
        `${appliedDetails(fixed.w, 'stream-stop')} ${checks(asked.posts)}`);
    check('stream-stop: off: the old video plays over the other player\'s item (the bug the fix is for)', off.loaded() === 1 && off.videos() === 1, `${off.loaded()} ${off.videos()}`);
});
test('stream-stop', async check => {
    // A player stopped before its first playbackstart (a first load stopped while it loads), so before its play is
    // wrapped: then its next item, and a change in it.
    // The first play never settles, as hls.js destroyed while it loads leaves it: no start is announced for it.
    let plays = 0;
    const t = await streamStops('f=&c=stream-stop', { unannounced: true, parts: player => {
        const play = player.play;
        player.play = function () { const answer = play.apply(this, arguments); return plays++ ? answer : new Promise(() => {}); };
    } });
    await t.stop();
    const wrapped = !!t.player.__wcfStop;
    await t.next();
    await t.plays();
    await t.change();
    await t.info();
    await t.encodings();
    await t.plays();
    check('stream-stop: a player stopped before its play was wrapped, then a change in its next item: played, nothing judged', !wrapped && t.playing() && t.loaded() === 2 && t.answered() === 1 && !t.player.isChangingStream && t.pm._currentPlayer === t.player && !appliedCount(t.w, 'stream-stop') && !checks(t.posts).length, `${t.loaded()} ${t.progress()} ${checks(t.posts)}`);
});
test('stream-stop', async check => {
    // 12.4's audio player fading out for a Stop during a change, then another song picked within the fade:
    // onPlaybackChanging unbinds onPlaybackStopped and stops the player (stop(false)), which fires 'stopped'.
    let t = null, after = null; // after Jellyfin's own stop(false): whether a stop was carried out, and the flag
    t = await streamStops('f=&c=stream-stop', { song: true, parts: player => {
        const stop = player.stop;
        player.stop = function (destroy) {
            const before = t && t.stops(), answer = stop.apply(this, arguments);
            if (destroy === false) { after = `${t.stops() - before} ${player.isChangingStream}`; }
            return answer;
        };
    } });
    await t.change();
    await t.info();
    await t.stop();
    const fading = t.player._isFadingOut;
    await t.next();
    check('stream-stop check: a \'stopped\' Jellyfin isn\'t listening to (onPlaybackChanging\'s stop during a fade): not the bug, the flag left to Jellyfin', fading && after === '0 true' && !checks(t.posts).length && !appliedCount(t.w, 'stream-stop'), `${fading} ${after} ${checks(t.posts)}`);
});
test('stream-stop', async check => {
    // Stop while the change's play loads, one of Jellyfin's playbackstop listeners throwing (remotecontrol.js's, with
    // nowplaying-stop off): the stop carried out all the same, and the load it ended still withheld from Jellyfin.
    const t = await streamStops(['stream-stop'], { early: true });
    await t.change();
    await t.info();
    await t.encodings();
    t.ev.on(t.pm, 'playbackstop', () => { throw new TypeError('Cannot read properties of null'); });
    await t.stop();
    const destroyed = t.destroyed();
    await t.plays(); // the load ended by the stop plays after all, on the element taken out of the page, which the fix silences (left())
    check('stream-stop: a playbackstop listener failing in the stop carried out: counted, the ended load\'s answer withheld', t.destroyed() === destroyed + 1 && t.stops() === 1 && t.stopped().join() === '5060000000' && !t.answered() && !t.playing() && t.left() === 0 && appliedCount(t.w, 'stream-stop') === 1,
        `${t.stops()} ${t.answered()} ${t.playing()} ${t.left()} ${appliedCount(t.w, 'stream-stop')}`);
});
