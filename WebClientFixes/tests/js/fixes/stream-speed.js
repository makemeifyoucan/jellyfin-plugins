// ================================================================ stream-speed (not reported; jellyfin-android #1023 is the app's own player's)
'use strict';
const {
    appliedCount, appliedDetails, AT_826, audioTrack, bitrate, checks, checksOf, modeOf, settle, speedChanges, test,
    transcoded, turns, until, wait
} = require('../shared');

test('stream-speed', async check => {
    const t = await speedChanges(['stream-speed']);
    const wrapped = t.player.play;
    await t.changes();
    const last = t.pm.streamInfos[t.pm.streamInfos.length - 1];
    const { answer, inner } = t.handed();
    await settle();
    check('stream-speed: the reload loads at 1x (as jellyfin-web 12.4 leaves it); Jellyfin\'s play had its stream and answers its own promise', t.rate() === 1 && last.item.Id === 'film1' && last.resetSubtitleOffset === false && answer === inner && typeof answer.then === 'function');
    await t.plays();
    check('stream-speed: once it plays, 1.5x again, through the player\'s own setPlaybackRate', t.rate() === 1.5 && t.sets.join() === '1.5', t.sets.join());
    check('stream-speed: counted', appliedCount(t.w, 'stream-speed') === 1 && appliedDetails(t.w, 'stream-speed')[0] === 'set 1.5x again after the video reloaded its stream', appliedDetails(t.w, 'stream-speed').join());
    t.w.Events.trigger(t.pm, 'playbackstart', [t.player, {}]); // the next item: the player wrapped once
    await t.reloads();
    await t.reloads();
    check('stream-speed: and each reload after it', t.player.play === wrapped && wrapped !== t.ownPlay && t.rate() === 1.5 && t.sets.join() === '1.5,1.5,1.5' && appliedCount(t.w, 'stream-speed') === 3, t.sets.join());
});
test('stream-speed', async check => {
    const t = await speedChanges([]);
    await t.reloads();
    check('stream-speed: off: the reload plays on at 1x (the bug the fix is for), the player\'s play untouched', t.rate() === 1 && !t.sets.length && t.player.play === t.ownPlay);
});
test('stream-speed', async check => {
    // Checking: 12.4 (back at 1x), a Jellyfin that sets the speed again on the element's playing (after this fix's
    // capturing listener), one that sets it half a second later, and 12.4 with a second reload within that second.
    const runs = await Promise.all([1, 2, 3, 4].map(() => speedChanges('f=&c=stream-speed')));
    const [buggy, onPlaying, later, again] = runs;
    onPlaying.elem.addEventListener('playing', () => { onPlaying.elem.playbackRate = 1.5; });
    later.elem.addEventListener('playing', () => setTimeout(() => { later.elem.playbackRate = 1.5; }, 500));
    const atPlay = []; // as each reload plays: what was judged by then, and 12.4's speed
    runs.forEach(t => t.elem.addEventListener('playing', () => atPlay.push(checks(t.posts).length + (t === buggy ? ' ' + t.rate() : ''))));
    await Promise.all(runs.map(t => t.reloads()));
    await again.reloads(); // at 1x: the first one's speed, judged once this one plays
    check('stream-speed check: Jellyfin gets a second to set the speed again itself', atPlay.sort().join() === '0,0,0,0,0 1', atPlay.join());
    await wait(1100);
    check('stream-speed check: 12.4: the bug, and 1.5x again (once, for two reloads in a row)', [buggy, again].every(t => checksOf(t) === 'stream-speed:bug' && t.rate() === 1.5 && t.sets.join() === '1.5'), [buggy, again].map(t => checksOf(t) + ' ' + t.sets.join()).join(' | '));
    check('stream-speed check: a Jellyfin setting it on the element\'s playing, or half a second later: clean passes, nothing set', [onPlaying, later].every(t => checksOf(t) === 'stream-speed:clean' && t.rate() === 1.5 && !t.sets.length && !appliedCount(t.w, 'stream-speed')), runs.map(t => checksOf(t)).join(' | '));
});
test('stream-speed', async check => {
    const runs = await Promise.all([speedChanges('f=&w=stream-speed'), speedChanges('f=&w=stream-speed')]);
    const [buggy, fixed] = runs;
    fixed.elem.defaultPlaybackRate = 1.5; // a Jellyfin whose reloads keep the speed
    await Promise.all(runs.map(t => t.reloads()));
    await wait(1100);
    check('stream-speed watch: 12.4: the bug reported, the fix back on, 1.5x again', checksOf(buggy) === 'stream-speed:bug' && modeOf(buggy.w, 'stream-speed') === 'fix' && buggy.rate() === 1.5, checksOf(buggy));
    check('stream-speed watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'stream-speed') === 'watch' && fixed.rate() === 1.5 && !fixed.sets.length);
});
test('stream-speed', async check => {
    // Not the user's speed when the reload came: SyncPlay catching up (1.07x, the session keeping 1.5x), 1x picked,
    // or no speed ever picked (nothing kept for the session).
    const runs = await Promise.all([speedChanges(['stream-speed']), speedChanges(['stream-speed'], { speed: '1' }), speedChanges(['stream-speed'], { speed: null })]);
    runs[0].elem.playbackRate = 1.07;
    await Promise.all(runs.map(t => t.reloads()));
    check('stream-speed: a speed that wasn\'t the user\'s (SyncPlay\'s, 1x, none kept): the reload left at 1x', runs.every(t => t.rate() === 1 && !t.sets.length && !appliedCount(t.w, 'stream-speed')));
});
test('stream-speed', async check => {
    // While it reloads: the user picks 1.25x (after the new source), or 1x; SyncPlay sets 1.07x.
    const runs = await Promise.all([1, 2, 3].map(() => speedChanges('f=&c=stream-speed')));
    await Promise.all(runs.map(t => t.changes()));
    runs[0].pm.setPlaybackRate(1.25);
    runs[1].pm.setPlaybackRate(1);
    runs[2].player.setPlaybackRate(1.07);
    await Promise.all(runs.map(t => t.plays()));
    await wait(1100);
    check('stream-speed: a speed picked while it reloads stays (1.25x, 1x), and so does SyncPlay\'s: nothing set, nothing judged', runs.map(t => t.rate()).join() === '1.25,1,1.07' && runs.every(t => t.sets.length === 1 && !checks(t.posts).length), runs.map(t => t.rate() + ' ' + checks(t.posts)).join(' | '));
});
test('stream-speed', async check => {
    // The next item: playbackManager's play of its first stream, whose speed the video page sets at its
    // playbackstart. Three runs, the next item's answer from the server a round trip away in each (nextItem):
    // - next: nothing reloading;
    // - during: a reload still loading, the fix on. It looks at the reload at once, before the next item is there;
    // - looking: the same, checking. It looks a second later, after the next item's own play (answered at once, so
    //   that the second can't pass first however slow the timers).
    const runs = await Promise.all([speedChanges(['stream-speed']), speedChanges(['stream-speed']), speedChanges('f=&c=stream-speed')]);
    const [next, during, looking] = runs;
    // atOnce: the answer comes as soon as it is asked for, with no timer passed since the stop.
    const nextItem = async (t, atOnce) => {
        const before = t.pm.streamInfos.length, stop = t.player.stop;
        if (atOnce) {
            t.player.stop = function () {
                t.player.stop = stop;
                (async () => {
                    for (let i = 0; i < 20 && !t.pm.held('playbackInfo'); i++) { await turns(); }
                    t.atOnce = t.pm.held('playbackInfo');
                    t.pm.unhold('playbackInfo');
                    t.pm.release('playbackInfo');
                })();
                return stop.apply(this, arguments);
            };
        }
        // The server's answer for the next item held past the stop of the one before, as a real round trip is:
        // 12.4 sends that request only once the stop has settled (playbackmanager.js 2683, 2738).
        t.pm.hold('playbackInfo');
        t.pm.play({ items: [transcoded('film2')], startPositionTicks: 1 });
        if (!atOnce) {
            await until(() => t.pm.held('playbackInfo'), 30000);
            await wait(5); // the cut-off reload's answer, and the fix's look at it a timer later, come first
            t.pm.unhold('playbackInfo');
            t.pm.release('playbackInfo');
        }
        await until(() => t.pm.streamInfos.length > before, 30000);
        await settle();
        await t.plays();
    };
    await nextItem(next);
    await during.changes();
    await nextItem(during);
    // Checking, the fix looks a second after the reload plays: the next item's own play comes first, and takes the look away.
    await looking.changes();
    await nextItem(looking, true);
    await wait(1100);
    const last = t => t.pm.streamInfos[t.pm.streamInfos.length - 1].item.Id;
    check('stream-speed: the next item: left to Jellyfin', last(next) === 'film2' && next.rate() === 1 && !next.sets.length, `${next.rate()} ${next.sets}`);
    // The reload's play, cut off by the next item's stop, still answers (playWithPromise takes an AbortError for a
    // play, htmlMediaHelper.js v12.4 201-208), on a stopped player whose <video> reads 1x: no reload that played, so
    // nothing is judged, set or counted.
    check('stream-speed: the next item as a reload still loads: left to Jellyfin (the reload cut off is no reload that played: nothing set, nothing counted)',
        last(during) === 'film2' && during.rate() === 1 && !during.sets.length && !appliedCount(during.w, 'stream-speed'), `${during.rate()} ${during.sets} ${appliedDetails(during.w, 'stream-speed')}`);
    check('stream-speed check: the next item as a reload still loads, begun before the look at that reload: nothing judged, nothing set', last(looking) === 'film2' && looking.atOnce === 1 && !looking.sets.length && !checks(looking.posts).length && !appliedCount(looking.w, 'stream-speed'),
        `${looking.rate()} ${looking.sets} ${checksOf(looking)}`);
});
test('stream-speed', async check => {
    // Reloads in a row: one begun once the one before plays (at 1.5x again), one begun while it still loads (at 1x:
    // its new source took the speed), and the retry after a reload that failed (onPlaybackError, through changeStream).
    const runs = await Promise.all([1, 2, 3].map(() => speedChanges(['stream-speed'])));
    const [after, during, retry] = runs;
    await after.reloads();
    await after.reloads();
    await during.changes();
    await during.changes(); // the first one's play ends as the second's source replaces it
    await wait(5);
    check('stream-speed: a reload begun while another loads: nothing set as the first one\'s play ends', during.rate() === 1 && !during.sets.length);
    await during.plays();
    await retry.changes();
    await retry.plays(false);
    const retried = retry.reads().length === 2;
    await retry.reload();
    await retry.plays();
    check('stream-speed: after another, during another, or retrying a failed one: 1.5x again, once for each that played', retried && after.sets.join() === '1.5,1.5' && during.sets.join() === '1.5' && retry.sets.join() === '1.5' && runs.every(t => t.rate() === 1.5), runs.map(t => t.sets.join()).join(' | ') + ' ' + retried);
});
test('stream-speed', async check => {
    // With stream-position, which wraps playbackManager's changes and the player's currentTime: each does its part.
    const t = await speedChanges(['stream-position', 'stream-speed']);
    await bitrate(t);
    await t.reload();
    await audioTrack(t); // during the reload: stream-position answers 8:26
    await t.plays();
    await t.reload(); // the second change's
    await t.plays();
    check('stream-speed with stream-position: both changes at 8:26, each reload playing at 1.5x', t.reads().join() === AT_826 + ',' + AT_826 && t.rate() === 1.5 && t.sets.join() === '1.5,1.5' && appliedCount(t.w, 'stream-position') === 1 && appliedCount(t.w, 'stream-speed') === 2, t.reads().join() + ' ' + t.sets.join());
});
test('stream-speed', async check => {
    // Other players, as playbackManager announces playbackstart with them (here the video player's body under their
    // ids): the audio player, a remote one, the Android app's own (ExoPlayer); and the app with its Web player,
    // jellyfin-web's own.
    const app = win => { win.NativeInterface = {}; };
    const others = await Promise.all(['htmlaudioplayer', 'chromecast', 'exoplayer'].map(id => speedChanges(['stream-speed'], { id, before: id === 'exoplayer' ? app : null })));
    const web = await speedChanges(['stream-speed'], { before: app });
    await Promise.all(others.concat(web).map(t => t.reloads()));
    check('stream-speed: the audio player, a remote one and the app\'s own: their play untouched, nothing set', others.every(t => t.player.play === t.ownPlay && t.rate() === 1 && !t.sets.length && !appliedCount(t.w, 'stream-speed')));
    check('stream-speed: the app with its Web player: 1.5x again', web.rate() === 1.5 && web.sets.join() === '1.5');
});
test('stream-speed', async check => {
    // jellyfin-web's internals differing: a player without getPlaybackRate, one whose getPlaybackRate fails as a
    // reload is handed over, a play answering no promise, playbackstart without a player.
    const silent = player => { const play = player.play; player.play = function () { if (player.silent) { player.unanswered = (player.unanswered || 0) + 1; return undefined; } return play.apply(this, arguments); }; };
    const [none, failing, noPromise] = await Promise.all([{ parts: player => { player.getPlaybackRate = undefined; } }, {}, { parts: silent }].map(o => speedChanges(['stream-speed'], o)));
    let heard = 0;
    none.w.Events.on(none.pm, 'playbackstart', () => { heard++; });
    none.w.Events.trigger(none.pm, 'playbackstart', []);
    await none.reloads();
    const rate = failing.player.getPlaybackRate;
    failing.player.getPlaybackRate = () => { throw new Error('no element'); };
    failing.handed();
    failing.player.getPlaybackRate = rate;
    await failing.plays();
    noPromise.player.silent = true;
    const { answer } = noPromise.handed();
    await wait(20);
    check('stream-speed: jellyfin-web\'s internals differing: Jellyfin\'s play and listeners run as they are, nothing set', none.player.play === none.ownPlay && heard === 1 && failing.player.play !== failing.ownPlay && answer === undefined && noPromise.player.unanswered === 1 && [none, failing, noPromise].every(t => !t.sets.length));
});
test('stream-speed', async check => {
    // The fix failing on the player's speed: before the reload (getPlaybackRate failing as the stream is handed
    // over), or once it plays (failing only then): the reload plays as Jellyfin leaves it (1x), Jellyfin's play
    // answering its own promise, nothing thrown, the failure listed.
    const [before, after] = await Promise.all([1, 2].map(() => speedChanges(['stream-speed'])));
    const breaks = t => { const rate = t.player.getPlaybackRate; t.player.getPlaybackRate = () => { throw new Error('no element'); }; return () => { t.player.getPlaybackRate = rate; }; };
    const handed = t => { try { return t.handed(); } catch (e) { return { threw: e }; } };
    const mend = breaks(before);
    const r = [handed(before), handed(after)];
    mend();
    // The speed kept, unreadable by the time the reload plays: from the play's answer (heard after the fix heard
    // it) until the fix has looked.
    r[1].answer.then(() => { const mended = breaks(after); setTimeout(mended, 1); });
    await before.plays();
    await after.plays();
    const failedOf = t => t.w.__webClientFixes.failed;
    check('stream-speed: the fix failing on the speed before the reload or once it plays: 1x as Jellyfin leaves it, Jellyfin\'s promise answered, nothing thrown, the failure listed', [before, after].every((t, i) => !r[i].threw && r[i].answer === r[i].inner && t.rate() === 1 && !t.sets.length && failedOf(t).includes('could not hook the playback speed: no element')),
        [before, after].map((t, i) => r[i].threw + ' ' + t.rate() + ' ' + t.sets.join() + ' ' + failedOf(t).join(' | ')).join(' || '));
});
