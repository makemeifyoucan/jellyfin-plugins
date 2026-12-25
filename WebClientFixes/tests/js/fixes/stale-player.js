// ================================================================ stale-player (#8900)
'use strict';
const {
    addMedia, appliedCount, checks, checksOf, filmItem, jellyfinPlayback, logDetail, modeOf, noteTimers, pending,
    reported, runAll, runNext, settle, sleep, songItem, test, turns, until, wait
} = require('../shared');

// The Android app's page (jellyfinPlayback, opts.app): jellyfin-web 12.4's playbackManager with Jellyfin's audio and
// video players and the app's own (ExoPlayer: it takes a video played full screen, and never becomes current). A song
// plays in the audio player (song); a film then goes to the app's player (film), for which playbackManager stops the
// audio player and leaves it current with nothing loaded: the leftover. Every later play fails on it (failed():
// those plays). The app hands out its playbackManager once its plugins have loaded (hand: NavigationHelper). No
// component subscribes to playbackManager here, so that the fix has it only once it is handed out.
// opts.leftover false: no leftover made first; opts.found false: not handed out (the test does it); opts.browser: no
// Android app, the third player another plugin's; opts.other: the songs play in another plugin's audio player;
// opts.web: the app set to Jellyfin's web player (no player of its own); opts.noFade: the audio player stops at once
// (as a TV's does), where a test times the stop itself.
// videoLeftover(): Jellyfin's video player left the same way (a film it plays in the page, then one the app's player
// takes), which the fix, switched on, doesn't let go at its stop. current(): the current player's id and item.
async function staleApp(fixes, opts = {}) {
    let other = null;
    const t = await jellyfinPlayback(fixes, {
        app: !opts.browser, unseen: !opts.browser, before: opts.before, pm: opts.pm, tv: opts.noFade,
        players: p => {
            other = Object.assign(p.another('otherplayer'), { canPlayItem: () => !!opts.other });
            return [other, p.audio, p.video].concat(opts.web ? [] : [p.exo]);
        }
    });
    const { pm, w } = t, ownPlay = pm.play;
    // A play that reaches onPlaybackChanging with no timer after play(), as 12.4 does when its bitrate test answers
    // from its cache (bitrateTest.ts v12.4 204-209): the fake's round trip there is held and answered within the
    // turn, so that a leftover cleared, or looked at, later than play() itself is seen. A song must get there within
    // the turn (the release throws if not); a film may ask the server first. Its answer: { playing }, the play's
    // promise, once the round trip is answered.
    const playNow = async o => {
        pm.hold('precheck');
        const playing = pm.play(o);
        playing.catch(() => {});
        await turns();
        pm.unhold('precheck');
        const first = o.items && o.items[0];
        if ((first && first.MediaType === 'Audio') || pm.held('precheck')) { pm.release('precheck'); }
        return { playing };
    };
    // such a play, until its start is reported
    const start = async o => { const before = t.starts(); await playNow(o); await t.started(before); };
    const song = id => start({ items: [songItem(id)] });
    const film = async id => {
        const before = t.exo.played.length;
        pm.play({ items: [filmItem(id)] }).catch(() => {});
        await until(() => t.exo.played.length > before, 30000);
        await settle();
    };
    const videoLeftover = async () => { await start({ items: [filmItem('paged')], fullscreen: false }); await film('film2'); };
    // afterStop: the current player once every listener has heard a stop; changing: onPlaybackChanging's stops heard.
    // A run asks for it once playbackManager is handed out: a subscriber before that would hand it to the fix.
    t.changing = 0;
    const watchStops = () => w.Events.on(pm, 'playbackstop', (e, info) => {
        if (info.nextItem) { t.changing++; }
        w.queueMicrotask(() => { t.afterStop = pm._currentPlayer; });
    });
    const current = () => { const p = pm._currentPlayer, item = p && pm.currentItem(p); return p ? `${p.id}/${item ? item.Id : '-'}` : 'none'; };
    if (opts.leftover !== false) {
        await song('song1');
        await film('film1');
    }
    if (opts.found !== false && !opts.browser) { t.hand(); }
    return Object.assign(t, { other, ownPlay, playNow, song, videoLeftover, watchStops, current, failed: () => pm.failedPlays.length, count: () => appliedCount(w, 'stale-player') });
}
// Runs one after another, so that no run's timers come between another's. Each run's page is closed as it ends
// (its timers stop), so that what a check reads later is what the run left.
const inTurn = async runs => { const done = []; for (const run of runs) { const t = await run(); t.w.close(); done.push(t); } return done; };
test('stale-player', async check => {
    const t = await staleApp(['stale-player']), { w, posts } = t;
    check('stale: (Jellyfin: the audio player left current with nothing loaded once the app\'s player has the film)', t.current() === 'htmlaudioplayer/-' && t.exo.played.join() === 'film1' && t.count() === 0, t.current());
    await wait(300);
    await t.song('a');
    check('stale: leftover cleared before play, so it plays', t.current() === 'htmlaudioplayer/a' && t.failed() === 0, `${t.current()} ${t.failed()}`);
    check('stale: counted', t.count() === 1 && /before play \(Html Audio Player\)/.test(logDetail(w, 0)));
    await wait(50);
    check('stale: reported to the server', posts.length === 1 && reported(posts).length === 1 && reported(posts)[0].Fix === 'stale-player' && /before play/.test(JSON.stringify(reported(posts)[0])), JSON.stringify(reported(posts)));
    await t.videoLeftover(); // a leftover again
    const left = t.current();
    await t.song('b');
    await wait(50);
    check('stale: second repair within a minute not reported again', left === 'htmlvideoplayer/-' && t.current() === 'htmlaudioplayer/b' && t.count() === 2 && posts.length === 1, `${left} ${t.current()} ${t.count()} ${posts.length}`);
});
test('stale-player', async check => {
    const t = await staleApp(['stale-player'], { found: false });
    await wait(700);
    const before = t.current();
    t.hand(); // the app's native plugins load after this script
    await wait(4600);
    await until(() => t.pm._currentPlayer === null);
    check('stale: playbackManager handed out later is found; leftover cleared when idle', before === 'htmlaudioplayer/-' && t.pm._currentPlayer === null && t.count() === 1, before);
});
test('stale-player', async check => {
    const t = await staleApp(['stale-player'], { leftover: false, found: false });
    await t.song('song1');
    t.hand();
    await wait(4600);
    check('stale: a player with something loaded is left alone', t.current() === 'htmlaudioplayer/song1' && !t.count(), t.current());
    await t.song('song2');
    check('stale: ...and not let go before the next play either', t.current() === 'htmlaudioplayer/song2' && !t.count() && !t.failed(), `${t.current()} ${t.count()}`);
});
test('stale-player', async check => {
    const t = await staleApp(['stale-player'], { found: false });
    addMedia(t.w, 'audio');
    t.hand();
    await wait(4600);
    check('stale: not cleared while an element has media loaded', t.current() === 'htmlaudioplayer/-', t.current());
});
test('stale-player', async check => {
    // jellyfin-web empties the audio player's element at every stop (resetSrc: src = '', then the attribute removed),
    // and Chromium keeps the old address in currentSrc, with nothing loaded (networkState empty, or no source). That
    // element has nothing loaded, so the leftover is still cleared once idle; one that picked a <source> and holds it
    // (networkState idle or loading) has media loaded. The element is the audio player's own, as its stop left it.
    await Promise.all([[0, false], [3, false], [1, true], [2, true]].map(async ([networkState, loaded]) => {
        const t = await staleApp(['stale-player'], { found: false }), w = t.w;
        const el = w.document.querySelector('.mediaPlayerAudio');
        const emptied = !!el && !el.getAttribute('src') && el.paused;
        Object.defineProperty(el, 'currentSrc', { get: () => 'http://srv/Audio/x/universal', configurable: true });
        Object.defineProperty(el, 'networkState', { get: () => networkState, configurable: true });
        t.hand();
        await wait(4600);
        if (!loaded) { await until(() => t.pm._currentPlayer === null); }
        check(loaded ? 'stale: a <source> the element holds (networkState ' + networkState + ') is media loaded: not cleared'
            : 'stale: an element Jellyfin emptied, its old currentSrc kept (networkState ' + networkState + '): cleared once idle',
        emptied && (loaded ? t.current() === 'htmlaudioplayer/-' && !t.count()
            : t.pm._currentPlayer === null && /idle/.test(logDetail(w, 0))), emptied + ' ' + JSON.stringify(w.__webClientFixes.log));
    }));
});
test('stale-player', async check => {
    const t = await staleApp(['wake-audio']);
    await wait(500);
    check('stale switched off: playbackManager untouched', t.pm.play === t.ownPlay && t.current() === 'htmlaudioplayer/-', t.current());
});
test('stale-player', async check => {
    // A browser: playbackManager found through Events.on (shuffle-order wants it), but no Android app.
    const t = await staleApp(['stale-player', 'shuffle-order'], { browser: true }), { w, pm } = t;
    w.Events.on(pm, 'playbackstart', () => {});
    await wait(4600);
    check('stale: a browser (no Android app): its playbackManager is left as it is', w.__webClientFixes.found.playbackManager && pm.play.__wcfShuffle && t.current() === 'htmlaudioplayer/-' && !t.count(), t.current());
    await t.playNow({ items: [songItem('a')] });
    await wait(20);
    check('stale: ...not even cleared before play', t.failed() === 1 && t.current() === 'htmlaudioplayer/-' && !!pm.play.__wcfShuffle, `${t.failed()} ${t.current()}`);
});
test('stale-player', async check => {
    const t = await staleApp(['stale-player'], { found: false }), w = t.w;
    // Like the app's NavigationPlugin: window.NavigationHelper first, its playbackManager right after.
    const helper = {};
    w.NavigationHelper = helper;
    helper.playbackManager = t.pm;
    await wait(20);
    await t.song('a');
    check('0.13 stale: playbackManager set just after NavigationHelper is still hooked', t.current() === 'htmlaudioplayer/a' && t.failed() === 0, `${t.current()} ${t.failed()}`);
});
test('stale-player', async check => {
    const t = await staleApp(['stale-player'], { leftover: false }), w = t.w;
    // Something else in the page has media loaded while the looks that the plays and stops start come, so that each
    // ends with nothing cleared, and only the look at coming back in front is left to clear the leftover: by then
    // the last of them has run (15 s after the last play).
    const busy = addMedia(w, 'audio', { paused: true });
    await t.song('song1');
    await wait(4000);
    await t.videoLeftover(); // the app's video player took over: the leftover, while the page was hidden
    await wait(20000);
    busy.remove();
    await wait(5000);
    const left = t.current();
    Object.defineProperty(w.document, 'hidden', { value: false, configurable: true });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
    const back = Date.now();
    await until(() => t.pm._currentPlayer === null, 30000);
    const took = Date.now() - back;
    check('0.13 stale: back in front: the leftover is cleared once idle 3 s', left === 'htmlvideoplayer/-' && t.pm._currentPlayer === null && /idle/.test(logDetail(w, 0)) && took >= 3400 && took < 6000, `${left} ${took} ${JSON.stringify(w.__webClientFixes.log)}`);
});
test('stale-player', async check => {
    // stale-player: in the app the leftover forms only after playbackManager's asynchronous bitrate detection, often
    // more than half a second after play(); playbackManager then announces the audio player's stop (nextMediaType
    // Video), and play()'s promise settles once the app's player has the video. Switched on, it is let go at that
    // stop; checking, the idle clean-up must still happen.
    // No fade here: the stop comes as the hold ends, 0.55 s after play(), so that the idle look (3.5 s after the stop)
    // comes before the check's own look (6.1 s after play()) on a slowed clock too.
    const run = async query => {
        const t = await staleApp(query, { leftover: false, noFade: true });
        await t.song('song1');
        t.watchStops();
        await wait(50);
        t.pm.hold('precheck');
        t.pm.play({ items: [filmItem('film')] }).catch(() => {});
        await wait(550);
        t.early = t.current(); // the song still there: nothing stopped yet
        t.pm.unhold('precheck');
        t.pm.release('precheck');
        await wait(5200);
        await until(() => t.pm._currentPlayer === null);
        return t;
    };
    const [on, checked] = await inTurn([() => run(['stale-player']), () => run('f=&c=stale-player')]);
    check('bug hunt: stale-player lets go of a leftover that forms more than half a second after play(), at its stop', on.early === 'htmlaudioplayer/song1' && on.afterStop === null && on.count() === 1 && /stopped for another player/.test(logDetail(on.w, 0)), on.early + ' ' + JSON.stringify(on.w.__webClientFixes.log));
    check('bug hunt: ...checking, cleared once idle', checked.afterStop === checked.audio && checked.pm._currentPlayer === null && /idle/.test(logDetail(checked.w, 0)), JSON.stringify(checked.w.__webClientFixes.log));
});

test('stale-player', async check => {
    // Another plugin's player left current with nothing loaded: that plugin's to let go, so it is neither cleared
    // before a play nor once idle.
    const t = await staleApp(['stale-player'], { other: true }), { w, posts } = t;
    const left = t.current();
    await wait(300);
    await t.playNow({ items: [songItem('a')] });
    await wait(20);
    check('stale: another plugin\'s player current with nothing loaded: not cleared before play (Jellyfin\'s play as it is)', left === 'otherplayer/-' && t.failed() === 1 && t.played().join() === 'song1' && t.current() === 'otherplayer/-' && !t.count(), `${left} ${t.failed()} ${t.played()}`);
    await wait(4300);
    check('stale: ...nor once idle, and nothing reported', t.current() === 'otherplayer/-' && !t.count() && !posts.length, JSON.stringify(w.__webClientFixes.log));
});

// Checking (c=) and watching (w=): a song playing (staleApp; opts.other: in another plugin's player), then play(args)
// and 6.7 s. how: 'buggy', 12.4 as it is (the film goes to the app's player, the audio player left current with
// nothing loaded); 'fixed', a Jellyfin that lets go of the stopped player before it announces the stop (a stand-in, on
// Events.trigger before this script wraps it; opts.noStopEvent: and never announces that stop); 'webplayer', the app
// set to Jellyfin's web player, which takes the film and becomes current.
const staleRun = async (query, how, args, opts = {}) => {
    let t = null;
    t = await staleApp(query, {
        leftover: false, other: opts.other, web: how === 'webplayer', pm: { library: { film: filmItem('film') } },
        before: win => {
            if (how !== 'fixed') { return; }
            const trigger = win.Events.trigger;
            win.Events.trigger = function (obj, name, args) {
                const info = args && args[0];
                if (t && obj === t.pm && name === 'playbackstop' && info && info.nextMediaType === 'Video') {
                    t.pm._currentPlayer = null;
                    if (opts.noStopEvent) { return; }
                }
                trigger.apply(this, arguments);
            };
        }
    });
    await t.song('song1');
    await wait(300);
    await t.playNow(args);
    await until(() => t.exo.played.length || /\/(film|song2)$/.test(t.current()), 30000); // the play has landed
    await wait(6700);
    return t;
};
test('stale-player', async check => {
    const film = { items: [filmItem('film')] }, byIds = { ids: ['film'] };
    const runs = await inTurn([
        () => staleRun('f=&c=stale-player', 'fixed', film),
        () => staleRun('f=&c=stale-player', 'fixed', byIds),
        () => staleRun('f=&c=stale-player', 'fixed', byIds, { noStopEvent: true }),
        () => staleRun('f=&c=stale-player', 'fixed', { items: [songItem('song2')] }),
        () => staleRun('f=&c=stale-player', 'buggy', film),
        () => staleRun('f=&w=stale-player', 'buggy', film),
        () => staleRun('f=&w=stale-player', 'fixed', film),
        () => staleRun('f=stale-player', 'fixed', film),
        () => staleRun('f=&c=stale-player', 'webplayer', film)
    ]);
    const [byItem, byId, byIdNoEvent, audioToAudio, buggy, watchBuggy, watchFixed, plain, webPlayer] = runs;
    check('0.15 stale check: the app\'s web or external player becoming current tells nothing (review)', webPlayer.current() === 'htmlvideoplayer/film' && checks(webPlayer.posts).length === 0, webPlayer.current() + ' ' + checksOf(webPlayer));
    check('stale check: a video took over and the audio player let go: clean', byItem.current() === 'none' && byItem.exo.played.join() === 'film' && checksOf(byItem) === 'stale-player:clean' && /let go/.test(byItem.posts.find(p => p.body.Result).body.Detail), checksOf(byItem));
    check('stale check: played by id, playbackManager\'s stop event tells it was a video: clean', byId.exo.played.join() === 'film' && checksOf(byId) === 'stale-player:clean', checksOf(byId));
    check('stale check: played by id with nothing saying it was a video: nothing told', byIdNoEvent.exo.played.join() === 'film' && byIdNoEvent.current() === 'none' && checks(byIdNoEvent.posts).length === 0, checksOf(byIdNoEvent));
    check('stale check: audio after audio isn\'t the situation: nothing told', audioToAudio.current() === 'htmlaudioplayer/song2' && checks(audioToAudio.posts).length === 0, audioToAudio.current());
    check('stale check: the leftover (#8900): repaired, and told as the bug', checksOf(buggy) === 'stale-player:bug' && buggy.pm._currentPlayer === null && buggy.count() === 1, checksOf(buggy));
    check('stale watch: the leftover: told, repaired, and the fix is on again here', checksOf(watchBuggy) === 'stale-player:bug' && watchBuggy.pm._currentPlayer === null && modeOf(watchBuggy.w, 'stale-player') === 'fix');
    check('stale watch: Jellyfin handling it tells nothing (clean passes are only for checks)', checks(watchFixed.posts).length === 0 && watchFixed.posts.length === 0);
    check('stale on: no checks told', checks(plain.posts).length === 0);
});
test('stale-player', async check => {
    // Another plugin's player playing the audio when a video starts: neither judged nor cleared, whether it lets go
    // or stays current with nothing loaded.
    const film = { items: [filmItem('film')] };
    const runs = await inTurn([
        () => staleRun('f=&c=stale-player', 'buggy', film, { other: true }),
        () => staleRun('f=&c=stale-player', 'fixed', film, { other: true }),
        () => staleRun('f=&w=stale-player', 'buggy', film, { other: true }),
        () => staleRun(['stale-player'], 'buggy', film, { other: true })
    ]);
    const [left, letGo, watched, on] = runs;
    check('stale check: another plugin\'s player left current with nothing loaded after a video: not the bug, not cleared', !checks(left.posts).length && left.current() === 'otherplayer/-' && !left.count(), left.current() + ' ' + checksOf(left));
    check('stale check: ...letting go: no clean pass either', letGo.current() === 'none' && !checks(letGo.posts).length, checksOf(letGo));
    check('stale watch and on: ...nothing reported or cleared', [watched, on].every(r => !r.posts.length && r.current() === 'otherplayer/-' && !r.count()), [watched, on].map(r => r.current() + ' ' + checksOf(r)).join(' / '));
});

// The Android app, a change of item from a song playing (staleApp; opts: its own). The server takes `slow` ms to
// answer for each new item (its PlaybackInfo, asked for as the player before begins to stop; opts.refused: it
// refuses the item, and playbackManager cancels the play). The audio player fades out for 0.6 s before it is stopped for another
// player's item, so that stop comes that much after the play. during(t): the test's steps, which wait for what they
// name (shows(now): until current() is that) and for no fixed time. answered: the server's answers so far;
// afterStop and changing: staleApp's watchStops; changes: each playerchange's [new player, target, previous
// player]; tap(item): playbackManager's play of it, through staleApp's playNow (settled: how many of those have settled).
const changeRun = async (query, slow, during, opts = {}) => {
    const t = await staleApp(query, Object.assign({ leftover: false }, opts));
    const { pm, w } = t;
    await t.song('song1');
    t.changes = [];
    w.Events.on(pm, 'playerchange', (e, ...args) => t.changes.push(args));
    t.watchStops();
    // the server: each PlaybackInfo asked for is answered `slow` ms later
    let serving = true, answering = 0;
    t.answered = 0;
    // one answer (with slow Infinity: when the test says); pm.release counts its arguments, so no error is none given
    t.answer = () => { t.answered++; pm.release('playbackInfo', ...(opts.refused ? [new Error('refused')] : [])); };
    t.shows = async now => { await until(() => t.current() === now, 30000); await wait(50); };
    pm.hold('playbackInfo');
    const server = (async () => {
        while (serving && slow !== Infinity) {
            if (pm.held('playbackInfo') > answering) {
                answering++;
                w.setTimeout(() => { answering--; t.answer(); }, slow);
            }
            await sleep(20);
        }
    })();
    t.settled = 0; // the taps' plays that have settled, either way
    t.tap = item => { const settled = () => { t.settled++; }; t.playNow({ items: [item] }).then(({ playing }) => playing.then(settled, settled)); };
    t.since = () => t.played().slice(1).join(); // the items handed to a player after song1
    await wait(50);
    try {
        await during(t);
    } finally { // the server's loop ends with the run, its last turn included
        serving = false;
        await server;
    }
    return t;
};
test('stale-player', async check => {
    // Bug review: a second song tapped while the server is slow to answer for the first. jellyfin-web swallows the
    // second (onPlaybackChanging) and plays the first; it isn't the leftover, so nothing is cleared or reported.
    const tapTwice = async t => { t.tap(songItem('song2')); await until(() => t.changing, 30000); t.tap(songItem('song3')); await t.shows('htmlaudioplayer/song2'); };
    const runs = await inTurn([() => changeRun(['stale-player'], 2500, tapTwice), () => changeRun('f=&c=stale-player', 2500, tapTwice)]);
    const [on, checked] = runs;
    check('0.15 stale: a play during a slow change of item isn\'t taken for the leftover: nothing cleared, Jellyfin\'s own order', !on.count() && on.since() === 'song2' && on.failed() === 1 && on.current() === 'htmlaudioplayer/song2', JSON.stringify({ applied: on.w.__webClientFixes.applied, played: on.played(), failed: on.failed(), log: on.w.__webClientFixes.log }));
    check('0.15 stale check: ...and not reported as the bug', !checks(checked.posts).includes('stale-player:bug') && !checked.count(), checksOf(checked));
});
test('stale-player', async check => {
    const runs = await inTurn([
        // The server takes 4.5 s: longer than the idle look's 3 s.
        () => changeRun('f=&c=stale-player', 4500, async t => { t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); }),
        // The next song through nextTrack (the queue, the now-playing bar), which goes round play(), and a tap meanwhile.
        () => changeRun(['stale-player'], 2500, async t => {
            t.pm.queue({ items: [songItem('song2')] });
            await wait(20);
            t.pm.nextTrack();
            await until(() => t.changing, 30000);
            t.tap(songItem('song3'));
            await t.shows('htmlaudioplayer/song2');
        })
    ]);
    const [slow, next] = runs;
    check('0.15 stale: a change of item slower than 3 s isn\'t cleared as idle', !slow.count() && slow.since() === 'song2' && !checks(slow.posts).length, JSON.stringify(slow.w.__webClientFixes.log));
    check('0.15 stale: a change of item from nextTrack holds back the clearing before play too', !next.count() && next.since() === 'song2' && next.failed() === 1, next.played() + ' ' + next.failed() + ' ' + JSON.stringify(next.w.__webClientFixes.log));
});

test('stale-player', async check => {
    // A play whose promise never settles (the server never answers for the next song) holds the judgement back for
    // 15 s at most. unnamed: a stand-in Jellyfin whose stop doesn't say what plays next, so that only the play
    // itself is under way; 12.4's names it, and the change of item it starts is held for its own 15 s too.
    const neverSettles = async unnamed => {
        const timers = [];
        const t = await staleApp(['stale-player'], { leftover: false, before: win => {
            noteTimers(win, timers, ms => ms > 10000);
            if (!unnamed) { return; }
            const trigger = win.Events.trigger;
            win.Events.trigger = function (obj, type, args) {
                if (type === 'playbackstop' && args && args[0] && args[0].nextItem) { args = [Object.assign({}, args[0], { nextItem: null, nextMediaType: null })]; }
                return trigger.call(this, obj, type, args);
            };
        } });
        await t.song('song1');
        await wait(50);
        t.pm.hold('playbackInfo');
        await t.playNow({ items: [songItem('song2')] });
        await wait(4000);
        return Object.assign(t, { timers, held: () => t.current() === 'htmlaudioplayer/-' && t.pm.held('playbackInfo') === 1 && pending(timers).length === timers.length && timers.every(timer => timer.ms > 15000 && timer.ms < 16000) });
    };
    const t = await neverSettles(true), { w, pm, timers } = t;
    check('0.15 stale: a play that never settles: nothing cleared while it may still land', t.held() && timers.length === 1, t.current() + JSON.stringify(timers));
    await runNext(timers);
    await wait(3700);
    await until(() => pm._currentPlayer === null);
    check('0.15 stale: ...15 s on, the leftover is cleared as idle', pm._currentPlayer === null && /idle/.test(logDetail(w, 0)), JSON.stringify(w.__webClientFixes.log));
    const named = await neverSettles(false);
    check('stale: ...nor with the stop naming the next song, as Jellyfin\'s does (the play and its change of item, 15 s each)', named.held() && named.timers.length === 2, named.current() + JSON.stringify(named.timers));
    await runAll(named.timers);
    await wait(3700);
    await until(() => named.pm._currentPlayer === null);
    check('stale: ...and 15 s on that leftover is cleared as idle too', named.pm._currentPlayer === null && /idle/.test(logDetail(named.w, 0)), JSON.stringify(named.w.__webClientFixes.log));
});

test('stale-player', async check => {
    // Switched on: let go at onPlaybackChanging's stop when the next item is one the stopped player doesn't play.
    // each tap plays a film item of its own: a play leaves its options on the item it starts with
    const appRun = (query, during, opts) => changeRun(query, 800, during, opts);
    const thenSong = start => async t => { start(t); await until(() => t.exo.played.length, 30000); t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); };
    const filmThenSong = thenSong(t => t.tap(filmItem('film')));
    // nextTrack (the queue, autoplay) going on to a video: 12.4 hands the app's player no items for a queued film it
    // hasn't played before in this page, so that play fails and playbackManager cancels it (item
    // wcf-bug-android-queued-film). The film is this run's own: one played before, here or in another run, would
    // carry the options of that play.
    const nextThenSong = async t => {
        t.pm.queue({ items: [filmItem('queued')] });
        t.w.setTimeout(() => t.pm.nextTrack(), 20);
        await until(() => t.changes.length, 30000);
        t.tap(songItem('song2'));
        await t.shows('htmlaudioplayer/song2');
    };
    // the same, the song tapped before the server answers for the film: only the change of item is under way (no
    // play() of the film's), and the song's play begins during it
    // (tapped as soon as every listener has heard the stop: Jellyfin cancels the film's play a few turns later)
    const nextSongMeanwhile = async t => {
        t.w.Events.on(t.pm, 'playbackstop', (e, info) => {
            if (!info.nextItem) { return; }
            t.w.queueMicrotask(() => { t.beforeTap = t.count(); t.tap(songItem('song2')); t.atTap = t.count(); });
        });
        t.pm.queue({ items: [filmItem('queued')] });
        t.w.setTimeout(() => t.pm.nextTrack(), 20);
        await t.shows('htmlaudioplayer/song2');
    };
    // a song tapped once the audio player is stopped for the film, the server still to answer for the film
    const songMeanwhile = async t => {
        t.tap(filmItem('film'));
        await until(() => t.changing, 30000);
        t.tap(songItem('song2'));
        t.atTap = t.count();
        await t.shows('htmlaudioplayer/song2');
    };
    // until the film has landed: in the app's player, or (landed) where that run's film ends
    const filmUntil = landed => async t => { t.tap(filmItem('film')); await until(() => landed(t), 30000); await wait(300); };
    const filmOnly = filmUntil(t => t.exo.played.length);
    // The film tapped and, once the audio player's stop for it has been heard (the fake asks the server as the fade
    // begins, so a timed answer could come before the stop, and Jellyfin would cancel with the player current),
    // meanwhile(t) if given, then the server's answer, until the play has settled.
    const filmAnswered = meanwhile => async t => {
        t.tap(filmItem('film'));
        await until(() => t.changing, 30000);
        if (meanwhile) { await meanwhile(t); }
        t.answer();
        await until(() => t.settled, 30000);
        await wait(300);
    };
    const filmRefused = filmAnswered();
    // ...then a song tapped, answered at once
    const refusedThenSong = async t => {
        await filmRefused(t);
        t.pm.unhold('playbackInfo');
        t.tap(songItem('song2'));
        await t.shows('htmlaudioplayer/song2');
    };
    // A stop as the film loads naming nothing next. announced(by): announced here by the test, of another plugin's
    // player, or of the audio player by a stand-in Jellyfin (12.4 announces none for a Stop then: the audio player,
    // emptied already, does nothing, htmlAudioPlayer/plugin.js v12.4 240-267). jellyfinStop: that Stop, as 12.4
    // carries it out.
    const announced = by => t => { t.w.Events.trigger(t.pm, 'playbackstop', [{ player: by(t), state: {}, nextItem: null, nextMediaType: null }]); };
    const jellyfinStop = t => { t.pm.stop(t.audio); };
    const filmStopped = stop => filmAnswered(async t => { await wait(100); stop(t); await wait(100); });
    const runs = await inTurn([
        () => appRun(['stale-player'], filmThenSong),
        () => appRun(['stale-player'], nextThenSong),
        () => changeRun(['stale-player'], 3000, songMeanwhile),
        () => changeRun(['stale-player'], 3000, nextSongMeanwhile),
        () => appRun(['stale-player'], filmUntil(t => t.current() === 'htmlvideoplayer/film'), { web: true }),
        () => appRun('f=&c=stale-player', filmOnly),
        () => appRun('f=&w=stale-player', filmOnly),
        () => appRun(['stale-player'], filmOnly, { other: true }),
        () => appRun(['stale-player'], async t => { t.tap(songItem('song2')); await t.shows('htmlaudioplayer/song2'); }),
        // no fade in these three: on a slowed clock the fade alone can outlast the 15 s a play counts as under way
        () => changeRun(['stale-player'], Infinity, filmStopped(announced(t => t.audio)), { noFade: true }),
        () => changeRun(['stale-player'], Infinity, filmStopped(announced(t => t.other)), { noFade: true }),
        () => changeRun(['stale-player'], Infinity, filmStopped(jellyfinStop), { noFade: true }),
        () => changeRun(['stale-player'], Infinity, filmRefused, { refused: true }),
        () => changeRun('f=&c=stale-player', Infinity, filmRefused, { refused: true }),
        () => changeRun(['stale-player'], Infinity, refusedThenSong, { refused: true }),
        () => changeRun('f=&c=stale-player', Infinity, refusedThenSong, { refused: true })
    ]);
    const [on, next, meanwhile, nextMeanwhile, web, checked, watched, other, songs, stopped, otherStop, ownStop, refusedOn, refusedChecked, songAfterOn, songAfterChecked] = runs;
    const log = r => JSON.stringify({ log: r.w.__webClientFixes.log, played: r.played(), app: r.exo.played, failed: r.failed(), current: r.current() });
    check('stale: the audio player stopped for a video in the app\'s player: let go at that stop, counted once the play settled, and the next song plays', on.afterStop === null && on.count() === 1 && /^stopped for another player \(Html Audio Player\)/.test(logDetail(on.w, 0)) && on.exo.played.join() === 'film' && on.current() === 'htmlaudioplayer/song2' && !on.failed(), log(on));
    const removed = r => r.changes.length === 1 && r.changes[0][0] === null && r.changes[0][2] === r.audio;
    // ...and the audio player's return for the next song, which the now-playing bar and the notification bind to again
    const removedAndBack = r => r.changes.length === 2 && removed({ changes: r.changes.slice(0, 1), audio: r.audio }) && r.changes[1][0] === r.audio && !r.changes[1][2];
    const changed = r => JSON.stringify(r.changes.map(c => c.map(x => x && x.id)));
    check('stale: ...through nextTrack, which Jellyfin cancels for the app\'s player: let go at the stop, the player change announced, not counted, and a song tapped then plays, the audio player\'s return announced', next.afterStop === null && removedAndBack(next) && !next.exo.played.length && next.current() === 'htmlaudioplayer/song2' && !next.count(), log(next) + ' ' + changed(next));
    check('stale: ...through nextTrack, a song tapped before the server answers for the film: the let go is counted as that play begins, with no play of the film\'s under way, and Jellyfin cancelling the film after it announces no player change', nextMeanwhile.afterStop === null && nextMeanwhile.beforeTap === 0 && nextMeanwhile.atTap === 1 && nextMeanwhile.count() === 1 && nextMeanwhile.failed() === 1 && !nextMeanwhile.changes.length && nextMeanwhile.current() === 'htmlaudioplayer/song2',
        log(nextMeanwhile) + ` ${nextMeanwhile.beforeTap} ${nextMeanwhile.atTap} ${nextMeanwhile.changes.length}`);
    check('stale: ...a song tapped before the film\'s play has settled: the let go is counted as that play begins, and the song plays', meanwhile.afterStop === null && meanwhile.atTap === 1 && meanwhile.count() === 1 && meanwhile.current() === 'htmlaudioplayer/song2', log(meanwhile) + ' ' + meanwhile.atTap);
    check('stale: the app set to Jellyfin\'s web player: let go at the stop, the video player current as it starts, not counted', web.afterStop === null && web.current() === 'htmlvideoplayer/film' && !web.count(), log(web));
    check('stale check and watch: not let go at the stop (it would hide what Jellyfin does)', [checked, watched].every(r => r.afterStop === r.audio), [checked, watched].map(log).join(' / '));
    check('stale: another plugin\'s player stopped for a video: not let go', other.afterStop === other.other && other.current() === 'otherplayer/-' && !other.count(), log(other));
    check('stale: a Jellyfin announcing a stop of the audio player before the film\'s play settled (a stand-in): let go at the stop, not counted', stopped.afterStop === null && !stopped.count(), log(stopped));
    check('stale: ...a Stop as the film loads, as 12.4 carries it out (no stop announced, the film still handed to the app\'s player): the let go counted once the play settles', ownStop.afterStop === null && ownStop.exo.played.join() === 'film' && ownStop.count() === 1, log(ownStop));
    check('stale: ...another plugin\'s player stopping meanwhile: counted all the same', otherStop.afterStop === null && otherStop.count() === 1, log(otherStop));
    check('stale: the film refused by the server after the let go: the player change cancelPlayback would have announced is announced, not counted, as Jellyfin does when checking', removed(refusedOn) && !refusedOn.pm._currentPlayer && !refusedOn.count() && removed(refusedChecked),
        [refusedOn, refusedChecked].map(r => `${log(r)} ${r.changes.length}`).join(' / '));
    check('stale: ...a song tapped after that plays, the audio player\'s return announced, as Jellyfin does when checking', [songAfterOn, songAfterChecked].every(r => removedAndBack(r) && r.current() === 'htmlaudioplayer/song2') && !songAfterOn.count(),
        [songAfterOn, songAfterChecked].map(r => `${log(r)} ${changed(r)}`).join(' / '));
    check('stale: audio after audio (the same player plays it): not let go', songs.afterStop === songs.audio && songs.current() === 'htmlaudioplayer/song2' && !songs.count(), log(songs));
});
