// ================================================================ audio-fade (not reported)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, filmItem, jellyfinPlayback, modeOf, sleep, songItem, test, until,
    wait
} = require('../shared');

// jellyfin-web 12.4's audio player under its playbackManager (jellyfinPlayback): the manager's stop is the player's
// stop(true), which fades the volume out by 0.15 every 100 ms with _isFadingOut set, clearing it at the last step,
// then puts the volume back and ends; a play over a song is onPlaybackChanging's stop(false), then the player's play,
// and one of a film its stop(true), the film's play chained on it. Every stop begins with cancelFadeTimeout(). The
// element's timeupdate and volumechange reach onTimeUpdate and onVolumeChange, which do nothing while the flag is
// set. opts.fixed: a Jellyfin whose stop ends a fade it cuts (the flag cleared, the volume put back; 'flag': only
// the flag cleared); opts.tv: no fade (supportsFade false); opts.id: another player, with the audio player's body,
// the only one in the list.
async function audioFades(fixes, opts = {}) {
    const t = await jellyfinPlayback(fixes, { tv: opts.tv, players: p => (opts.id ? [Object.assign(p.audio, { id: opts.id })] : [p.audio, p.video]) });
    const player = t.audio, STEP = 100;
    // The page's own element (the player takes one with this class), its volume's sets noted.
    const elem = t.w.document.createElement('audio'), volume = Object.getOwnPropertyDescriptor(t.w.HTMLMediaElement.prototype, 'volume');
    elem.className = 'mediaPlayerAudio';
    elem.sets = [];
    Object.defineProperty(elem, 'volume', { get: () => volume.get.call(elem), set: v => { elem.sets.push(v); volume.set.call(elem, v); }, configurable: true });
    t.w.document.body.appendChild(elem);
    if (opts.fixed) {
        const stop = player.stop;
        let from = null;
        player.stop = function (destroyPlayer) {
            if (player._isFadingOut) {
                player._isFadingOut = false;
                if (opts.fixed !== 'flag') { elem.volume = from; }
            }
            from = elem.volume;
            return stop.apply(this, arguments);
        };
    }
    const ownStop = player.stop, ownPlay = player.play;
    const counts = { timeupdates: 0, volumechanges: 0 };
    t.w.Events.on(player, 'timeupdate', () => { counts.timeupdates++; });
    t.w.Events.on(player, 'volumechange', () => { counts.volumechanges++; });
    // plays(id): playbackManager plays a song, over whatever plays, until it has started; ticks(s): the element
    // plays on to s seconds; midFade(): two and a half steps, into a fade begun just before.
    const plays = async id => {
        const before = t.starts();
        t.pm.play({ items: [songItem(id)] });
        await t.started(before);
    };
    const midFade = () => wait(STEP * 2 + STEP / 2);
    const ticks = to => t.media.advance(elem, to - elem.currentTime);
    // Stop, then a song played two steps into its fade.
    const quickChange = async () => {
        t.pm.stop();
        await midFade();
        await plays('song2');
    };
    // playbackManager's stop, its whole fade, and on until its promise settles and its stop is reported (a round
    // trip of its own).
    const fullStop = async () => {
        let done = false;
        const reported = t.stopReports().length;
        t.pm.stop().then(() => { done = true; });
        await wait(STEP * 20);
        await until(() => done && t.stopReports().length > reported, 30000);
    };
    return Object.assign(t, { player, elem, ownStop, ownPlay, counts, plays, ticks, midFade, quickChange, fullStop, saved: () => Number(t.deps.appSettings.get('volume') || 1), STEP });
}
test('audio-fade', async check => {
    const t = await audioFades(['audio-fade']);
    await t.plays('song1');
    t.ticks(30);
    await t.quickChange();
    const elem = t.elem;
    check('audio-fade: a stop cut short by another, then a play: the flag cleared, the volume back at 1', t.player._isFadingOut === false && elem.volume === 1 && elem.sets.slice(-1)[0] === 1, elem.sets.join());
    check('audio-fade: counted', appliedCount(t.w, 'audio-fade') === 1 && appliedDetails(t.w, 'audio-fade')[0] === 'let the audio player report its time again after a stop cut its fade-out short, and put its volume back', appliedDetails(t.w, 'audio-fade').join());
    check('audio-fade: song 1 reported at 30 s (onPlaybackChanging\'s stop)', t.stopReports().join() === '30', t.stopReports().join());
    const before = t.counts.timeupdates;
    t.ticks(5);
    await wait(10);
    check('audio-fade: song 2 reports its time (timeupdate), and the volume put back is saved', t.counts.timeupdates === before + 1 && t.player._currentTime === 5 && t.saved() === 1 && t.counts.volumechanges > 0, t.counts.timeupdates);
    await t.fullStop();
    check('audio-fade: song 2\'s stop, a full fade: reported at 5 s, the volume back at 1, nothing more done', t.stopReports().slice(-1)[0] === 5 && elem.volume === 1 && t.player._isFadingOut === false && appliedCount(t.w, 'audio-fade') === 1, t.stopReports().join());
    check('audio-fade: the player\'s stop wrapped (its own runs inside), its play left as Jellyfin\'s', t.player.stop !== t.ownStop && t.player.play === t.ownPlay);
});
test('audio-fade', async check => {
    // The fix failing after Jellyfin's stop (here the player refusing to have its flag cleared as the fix ends the
    // cut fade): the stop as Jellyfin left it (reported at 30 s, the flag still set, the volume where the fade was
    // cut), its answer Jellyfin's, nothing thrown, the failure listed.
    const t = await audioFades(['audio-fade']);
    let fading = false, held = false;
    Object.defineProperty(t.player, '_isFadingOut', { get: () => fading, set: v => { if (held && !v) { throw new Error('flag held'); } fading = v; }, configurable: true });
    await t.plays('song1');
    t.ticks(30);
    t.pm.stop();
    await t.midFade();
    held = true;
    let threw = null, answer = null;
    try { answer = t.player.stop(false); } catch (e) { threw = e; }
    held = false;
    const elem = t.elem, failed = t.w.__webClientFixes.failed;
    check('audio-fade: the fix failing after Jellyfin\'s stop: as Jellyfin left it, its answer passed on, nothing thrown, the failure listed', !threw && typeof (answer && answer.then) === 'function' && t.stopReports().join() === '30' && t.player._isFadingOut === true && elem.volume < 1 && !appliedCount(t.w, 'audio-fade') && failed.includes('could not hook the audio player\'s stop: flag held'), threw + ' ' + t.stopReports().join() + ' ' + t.player._isFadingOut + ' ' + elem.volume + ' ' + failed.join(' | '));
});
test('audio-fade', async check => {
    // The fix failing before Jellyfin's stop (here the player's element unreadable the first time the fix reads
    // it): Jellyfin's stop runs all the same (its fade begun, its answer passed on), nothing thrown, the failure
    // listed.
    const t = await audioFades(['audio-fade']);
    await t.plays('song1');
    t.ticks(30);
    const elem = t.elem;
    let armed = true;
    Object.defineProperty(t.player, '_mediaElement', { get: () => { if (armed) { armed = false; throw new Error('no element'); } return elem; }, set: () => {}, configurable: true });
    let threw = null, answer = null;
    try { answer = t.player.stop(true, true); } catch (e) { threw = e; }
    const failed = t.w.__webClientFixes.failed;
    check('audio-fade: the fix failing before Jellyfin\'s stop: Jellyfin\'s stop runs (its fade begun), its answer passed on, nothing thrown, the failure listed', !threw && typeof (answer && answer.then) === 'function' && t.player._isFadingOut === true && elem.volume < 1 && failed.includes('could not hook the audio player\'s stop: no element'), threw + ' ' + t.player._isFadingOut + ' ' + elem.volume + ' ' + failed.join(' | '));
});
test('audio-fade', async check => {
    // The fix failing as a second fade (a stop(true) cutting the first) ends (here the player's element unreadable
    // by then): Jellyfin's stop as it left it, the failure listed.
    const t = await audioFades(['audio-fade']);
    // Armed once Jellyfin's stop has settled, all its own reads done (the stop's report, the player's destroy):
    // heard under the fix's wrapper, so ahead of the fix's own callback.
    const stop = t.player.stop;
    let armed = false;
    t.player.stop = function () { const answer = stop.apply(this, arguments); answer.then(() => { armed = true; }); return answer; };
    await t.plays('song1');
    t.ticks(30);
    t.pm.stop();
    await t.midFade();
    let settled = false;
    t.pm.stop().then(() => { settled = true; });
    const elem = t.elem;
    Object.defineProperty(t.player, '_mediaElement', { get: () => { if (armed) { armed = false; throw new Error('no element'); } return elem; }, set: () => {}, configurable: true });
    await wait(t.STEP * 20);
    await until(() => settled);
    await wait(5);
    const failed = t.w.__webClientFixes.failed;
    check('audio-fade: the fix failing as a second fade ends: Jellyfin\'s stop settled, nothing counted, the failure listed', settled && !appliedCount(t.w, 'audio-fade') && failed.includes('could not hook the audio player\'s stop: no element'), settled + ' ' + failed.join(' | '));
});
test('audio-fade', async check => {
    const t = await audioFades([]);
    await t.plays('song1');
    t.ticks(30);
    await t.quickChange();
    const elem = t.elem, before = t.counts.timeupdates;
    t.ticks(5);
    await wait(10);
    check('audio-fade: off: stuck (12.4): the flag still set, the volume where the fade was cut, no timeupdate', t.player._isFadingOut === true && elem.volume > 0 && elem.volume < 1 && t.counts.timeupdates === before && t.player.stop === t.ownStop && t.player.play === t.ownPlay, elem.volume);
    await t.fullStop();
    check('audio-fade: off: song 2\'s stop is reported at 0 s', t.stopReports().slice(-1)[0] === 0, t.stopReports().join());
});
test('audio-fade', async check => {
    // Checking: 12.4, a Jellyfin that ends a fade its stop cuts, and one that only clears the flag.
    const runs = await Promise.all([audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade', { fixed: true }), audioFades('f=&c=audio-fade', { fixed: 'flag' })]);
    const [buggy, fixed, half] = runs;
    await Promise.all(runs.map(async t => { await t.plays('song1'); t.ticks(30); await t.quickChange(); t.ticks(5); }));
    check('audio-fade check: 12.4: the bug, and repaired (flag cleared, volume back, time reported)', checksOf(buggy) === 'audio-fade:bug' && buggy.player._isFadingOut === false && buggy.elem.volume === 1 && buggy.player._currentTime === 5 && appliedCount(buggy.w, 'audio-fade') === 1, checksOf(buggy));
    check('audio-fade check: a Jellyfin that ends the cut fade itself: a clean pass, nothing done', checksOf(fixed) === 'audio-fade:clean' && fixed.player._isFadingOut === false && fixed.elem.volume === 1 && !appliedCount(fixed.w, 'audio-fade'), checksOf(fixed));
    check('audio-fade check: a Jellyfin that clears the flag but leaves the volume cut: the bug, the volume put back', checksOf(half) === 'audio-fade:bug' && half.elem.volume === 1 && half.player._currentTime === 5 && appliedDetails(half.w, 'audio-fade').join() === 'put the audio player\'s volume back after a stop cut its fade-out short', checksOf(half) + ' ' + appliedDetails(half.w, 'audio-fade').join());
});
test('audio-fade', async check => {
    const runs = await Promise.all([audioFades('f=&w=audio-fade'), audioFades('f=&w=audio-fade', { fixed: true })]);
    const [buggy, fixed] = runs;
    await Promise.all(runs.map(async t => { await t.plays('song1'); await t.quickChange(); t.ticks(5); }));
    check('audio-fade watch: 12.4: the bug reported, the fix back on, that stop repaired', checksOf(buggy) === 'audio-fade:bug' && modeOf(buggy.w, 'audio-fade') === 'fix' && buggy.player._isFadingOut === false && buggy.elem.volume === 1, checksOf(buggy));
    check('audio-fade watch: a Jellyfin without the bug: nothing reported, still watching', !fixed.posts.length && modeOf(fixed.w, 'audio-fade') === 'watch' && !appliedCount(fixed.w, 'audio-fade'));
});
test('audio-fade', async check => {
    // A full fade (the stop left alone), and a stop without one (onPlaybackChanging's, from one item to the next),
    // checking: neither is the situation, so nothing is done or reported.
    const runs = await Promise.all([audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade')]);
    const [full, plain] = runs;
    await full.plays('song1');
    full.ticks(30);
    full.elem.volume = 0.5;
    await wait(5);
    await full.fullStop();
    check('audio-fade: a full fade: Jellyfin puts the volume back (0.5) and reports 30 s, untouched', full.elem.volume === 0.5 && full.player._isFadingOut === false && full.stopReports().join() === '30' && full.saved() === 0.5, full.elem.sets.join());
    await plain.plays('song1');
    plain.ticks(12);
    await plain.plays('song2');
    plain.ticks(1);
    check('audio-fade: a stop without a fade: reported at 12 s, the next item\'s time reported, untouched', plain.stopReports().join() === '12' && plain.player._currentTime === 1 && plain.elem.sets.join() === '1');
    check('audio-fade: neither stepped in nor checked', runs.every(t => !appliedCount(t.w, 'audio-fade') && !checks(t.posts).length));
});
test('audio-fade', async check => {
    // A second stop(true) cutting the fade (Stop twice; something played on another player), then the next item plays:
    // Jellyfin fades out again from the cut level and puts that back (unsaved: its stop lets the player go, the
    // element's events unbound, before the element's volumechange comes). On, the first fade's volume is put back
    // once the second ends. Off, on, checking 12.4 and a Jellyfin that ends the cut fade, watching 12.4, and on with
    // the second stop in the first fade's last step (from 0.15 or less, Jellyfin's second fade has a single step).
    // Either way the first stop's promise never settles (see the next test).
    const runs = await Promise.all([audioFades([]), audioFades(['audio-fade']), audioFades('f=&c=audio-fade'), audioFades('f=&c=audio-fade', { fixed: true }), audioFades('f=&w=audio-fade'), audioFades(['audio-fade'])]);
    const [off, on, buggy, fixed, watched, late] = runs;
    await Promise.all(runs.map(async t => {
        await t.plays('song1');
        t.ticks(30);
        t.settled = [false, false];
        t.pm.stop().then(() => { t.settled[0] = true; });
        if (t === late) {
            while (t.elem.volume > 0.15) { await sleep(t.STEP / 4); }
        } else {
            await t.midFade();
        }
        t.cutAt = t.elem.volume;
        t.pm.stop().then(() => { t.settled[1] = true; });
        await wait(t.STEP * 20);
        await until(() => t.settled[1]);
        await t.plays('song2');
        t.ticks(4);
        await wait(10);
    }));
    const v = t => t.elem.volume;
    check('audio-fade: off: song 2 plays at the cut level, not saved (the player let go before the element says so); one stop report (30 s)', v(off) > 0 && v(off) < 1 && off.saved() === 1 && off.player._currentTime === 4 && off.stopReports().join() === '30' && off.settled.join() === 'false,true', v(off) + ' ' + off.settled + ' saved ' + off.saved() + ' time ' + off.player._currentTime + ' reports ' + off.stopReports().join());
    check('audio-fade: on: the first fade\'s volume put back once the second ends: song 2 plays at 1, saved; one stop report', v(on) === 1 && on.saved() === 1 && on.player._currentTime === 4 && on.stopReports().join() === '30' && on.settled.join() === 'false,true' && appliedDetails(on.w, 'audio-fade').join() === 'put the audio player\'s volume back after a stop cut its fade-out short', v(on) + ' ' + on.settled + ' ' + appliedDetails(on.w, 'audio-fade').join());
    check('audio-fade: on: cut in the first fade\'s last step (a one-step second fade): put back all the same', late.cutAt > 0 && late.cutAt <= 0.15 && v(late) === 1 && late.saved() === 1 && appliedCount(late.w, 'audio-fade') === 1, late.cutAt + ' ' + v(late));
    check('audio-fade check: 12.4: the bug, the volume put back; a Jellyfin that ends the cut fade: a clean pass', checksOf(buggy) === 'audio-fade:bug' && v(buggy) === 1 && buggy.saved() === 1 && checksOf(fixed) === 'audio-fade:clean' && v(fixed) === 1 && !appliedCount(fixed.w, 'audio-fade'), checksOf(buggy) + ' ' + checksOf(fixed));
    check('audio-fade watch: 12.4: the bug reported, the fix back on, the volume put back', checksOf(watched) === 'audio-fade:bug' && modeOf(watched.w, 'audio-fade') === 'fix' && v(watched) === 1 && watched.saved() === 1, checksOf(watched) + ' ' + v(watched));
});
test('audio-fade', async check => {
    // The stop whose fade a stop(false) cuts (playbackManager.stop's promise: player.stop(true, true)) stays unsettled,
    // on and checking as off: in 12.4 that is what drops what the new play superseded (a player switch's play, which
    // playAfterBitrateDetect chains on onPlaybackChanging's stop; remotecontrolautoplay's transfer to a remote player,
    // on playbackManager.stop's), so settling it would let that go ahead too: two items playing, or a Stopped one
    // starting. Then Stop twice and the cut: neither settles, and the volume from before both is put back.
    const runs = await Promise.all([audioFades(['audio-fade']), audioFades('f=&c=audio-fade'), audioFades([]), audioFades(['audio-fade'])]);
    const [on, checked, off, twice] = runs;
    await Promise.all(runs.map(async t => {
        await t.plays('song1');
        t.settled = [];
        t.pm.stop().then(() => { t.settled.push(1); }, () => { t.settled.push('failed'); });
        await t.midFade();
        if (t === twice) {
            t.pm.stop().then(() => { t.settled.push(2); }, () => { t.settled.push('failed'); }); // cut at once
        }
        await t.plays('song2');
        await wait(t.STEP * 20);
    }));
    check('audio-fade: on, checking and off: the cut stop\'s promise never settles', [on, checked, off].every(t => !t.settled.length), [on, checked, off].map(t => t.settled.join()).join(' | '));
    check('audio-fade: on and checking: the cut repaired all the same', [on, checked].every(t => t.player._isFadingOut === false && t.elem.volume === 1 && appliedCount(t.w, 'audio-fade') === 1));
    check('audio-fade: Stop twice, then the cut: neither settles, the volume back at 1 (the first fade\'s)', !twice.settled.length && twice.elem.volume === 1 && twice.player._isFadingOut === false && appliedCount(twice.w, 'audio-fade') === 1, twice.settled.join() + ' ' + twice.elem.volume);
});
test('audio-fade', async check => {
    // Audio playing, a video picked (onPlaybackChanging switching players: stop(true), the video's play chained on its
    // promise), then a song within the fade (onPlaybackChanging for the same player: stop(false)): the switch stays
    // dropped, as in 12.4, and the flag and the volume are put right for the song.
    const runs = await Promise.all([audioFades(['audio-fade']), audioFades([])]);
    const [on, off] = runs;
    await Promise.all(runs.map(async t => {
        await t.plays('song1');
        t.ticks(20);
        t.pm.play({ items: [filmItem('film1')] });
        await t.midFade();
        await t.plays('song2');
        t.ticks(3);
        await wait(t.STEP * 20);
    }));
    check('audio-fade: a switch cut by a song: the video never plays (on, as off)', [on, off].every(t => t.pm.streamInfos.every(si => si.item.MediaType === 'Audio')), [on, off].map(t => t.pm.streamInfos.map(si => si.item.Id).join()).join(' | '));
    check('audio-fade: the song: the flag cleared, its time reported, the volume back at 1, saved', on.player._isFadingOut === false && on.player._currentTime === 3 && on.elem.volume === 1 && on.saved() === 1 && appliedDetails(on.w, 'audio-fade').join() === 'let the audio player report its time again after a stop cut its fade-out short, and put its volume back', appliedDetails(on.w, 'audio-fade').join());
    check('audio-fade: off: the song stuck (12.4)', off.player._isFadingOut === true && off.player._currentTime !== 3 && off.elem.volume < 1);
});
test('audio-fade', async check => {
    // A fade the fix didn't see (Jellyfin's own stop, as if begun before the page hooked the player), cut by a stop:
    // that stop finds the flag set and clears it, leaving the volume, which isn't known; checking, that is the bug.
    const runs = await Promise.all([audioFades(['audio-fade']), audioFades('f=&c=audio-fade')]);
    await Promise.all(runs.map(async t => {
        await t.plays('song1');
        t.ownStop(true, true);
        await t.midFade();
        // The level at the cut itself: the play's stop comes a few turns into it, and a step of the fade may run first.
        t.w.Events.on(t.player, 'stopped', () => { if (t.cutAt === undefined) { t.cutAt = t.elem.volume; } });
        await t.plays('song2');
        t.ticks(3);
    }));
    check('audio-fade: a fade the fix didn\'t see, cut: the flag cleared at that stop, the next item\'s time reported, the volume left', runs.every(t => t.player._isFadingOut === false && t.player._currentTime === 3 && t.cutAt < 1 && t.elem.volume === t.cutAt && appliedDetails(t.w, 'audio-fade').join() === 'let the audio player report its time again after a stop cut its fade-out short'), runs.map(t => `${t.cutAt} ${t.elem.volume} ${appliedDetails(t.w, 'audio-fade').join()}`).join(' | '));
    check('audio-fade check: that is the bug', checksOf(runs[1]) === 'audio-fade:bug' && !checks(runs[0].posts).length);
});
test('audio-fade', async check => {
    // Other players (the video player, a remote one), a TV (no fade), and jellyfin-web's internals differing (a
    // player without stop, playbackstart without a player): Jellyfin's own run as they are.
    const runs = await Promise.all([audioFades(['audio-fade'], { id: 'htmlvideoplayer' }), audioFades(['audio-fade'], { id: 'chromecast' }), audioFades(['audio-fade'], { tv: true })]);
    const [video, remote, tv] = runs;
    await Promise.all(runs.map(async t => { await t.plays('song1'); t.ticks(8); await t.quickChange(); t.ticks(2); }));
    check('audio-fade: other players: their stop and play untouched, stuck as Jellyfin leaves them', [video, remote].every(t => t.player.stop === t.ownStop && t.player.play === t.ownPlay && t.player._isFadingOut === true && !appliedCount(t.w, 'audio-fade')));
    check('audio-fade: a TV (no fade): wrapped, nothing to do', tv.player.stop !== tv.ownStop && !tv.player._isFadingOut && tv.player._currentTime === 2 && tv.stopReports().join() === '8' && !appliedCount(tv.w, 'audio-fade'), tv.stopReports().join());
    const odd = await audioFades(['audio-fade']);
    let heard = 0;
    odd.w.Events.on(odd.pm, 'playbackstart', () => { heard++; });
    odd.w.Events.trigger(odd.pm, 'playbackstart', []);
    const noStop = { id: 'htmlaudioplayer', play() {} };
    odd.w.Events.trigger(odd.pm, 'playbackstart', [noStop, {}]);
    check('audio-fade: playbackstart without a player, or a player without stop: left alone', heard === 2 && !noStop.__wcfFade && Object.keys(noStop).join() === 'id,play');
});
