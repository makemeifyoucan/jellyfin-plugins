// ================================================================ nowplaying-stop
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, fakePm, filmItem, htmlAudioPlayer, jellyfinEvents, jellyfinPlayback,
    logDetail, modeOf, otherPlayer, reported, setup, stopGuarded, test, throws, wait
} = require('../shared');

// Now Playing (hash, #/queue unless given) on a phone (layout 'desktop': not), Emby.Page.back counted (backs());
// lateEvents: Events set 0.6 s after the script, as on a slow start. jellyfinTrigger: jellyfin-web's own trigger.
const npRun = async (query, opts = {}) => {
    const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
    let backs = 0;
    const env = await setup(query, { hash: opts.hash || '#/queue', events: !opts.lateEvents && events, before: win => { win.Emby = { Page: { back() { backs++; return Promise.resolve(); } } }; } });
    if (opts.lateEvents) { await wait(600); env.w.Events = events; }
    if (opts.layout !== 'desktop') { env.doc.documentElement.classList.add('layout-mobile'); }
    await wait(300);
    return Object.assign(env, { events, jellyfinTrigger, backs: () => backs });
};
test('nowplaying-stop', async check => {
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    const player = {}, ran = [];
    s.events.on(player, 'playbackstop', () => ran.push('bar'));
    // like remotecontrol.js in the phone layout: fails before its appRouter.back()
    s.events.on(player, 'playbackstop', (e, state) => { ran.push('nowplaying'); if (!state.NextMediaType) { const item = undefined; return item.Type; } });
    s.events.on(player, 'playbackstop', () => ran.push('after'));
    const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
    check('stop: a failing listener no longer stops the rest (or playbackManager\'s clean-up)', !threw && ran.join(',') === 'bar,nowplaying,after', ran.join(','));
    check('stop: Now Playing closed as it meant to', s.backs() === 1);
    check('stop: counted and noted', appliedCount(s.w, 'nowplaying-stop') === 1 && /asked Jellyfin to close Now Playing/.test(logDetail(s.w, 0)));
    await wait(50);
    check('stop: reported', reported(s.posts).some(p => p.Fix === 'nowplaying-stop'));
});
test('nowplaying-stop', async check => {
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    const player = {};
    s.events.on(player, 'playbackstop', () => { s.w.Emby.Page.back(); }); // a listener already went back
    s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
    s.events.trigger(player, 'playbackstop', [{}]);
    check('stop: no second back when a listener already went back', s.backs() === 1);
});
test('nowplaying-stop', async check => {
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    const player = {};
    s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]);
    check('stop: next item coming: stays on Now Playing', s.backs() === 0);
});
test('nowplaying-stop', async check => {
    const s = await npRun(['nowplaying-stop'], { hash: '#/home', layout: 'desktop' });
    const player = {};
    s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
    s.events.trigger(player, 'playbackstop', [{}]);
    check('stop: away from Now Playing: no back', s.backs() === 0 && appliedCount(s.w, 'nowplaying-stop') === 1);
});
test('nowplaying-stop', async check => {
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop', lateEvents: true });
    const player = {};
    s.events.on(player, 'timeupdate', () => { throw new Error('x'); });
    let otherThrew = false;
    try { s.events.trigger(player, 'timeupdate'); } catch (e) { otherThrew = true; }
    check('stop: Events set after this script are guarded too; other events dispatched as Jellyfin does', s.w.Events.trigger !== s.jellyfinTrigger && otherThrew);
    const okPlayer = {}, seen = [];
    s.events.on(okPlayer, 'playbackstop', (e, st) => seen.push(e.type + ':' + st.x));
    s.events.trigger(okPlayer, 'playbackstop', [{ x: 1 }]);
    s.events.trigger({}, 'playbackstop', []);
    check('stop: normal stops unchanged (same arguments), no back, nothing counted', seen.join() === 'playbackstop:1' && s.backs() === 0 && !appliedCount(s.w, 'nowplaying-stop'));
});
test('nowplaying-stop', async check => {
    const events = jellyfinEvents(), jellyfinTrigger = events.trigger;
    const { w } = await setup(['nowplaying-stop'], { events: events });
    check('0.13 timer: Events already there: guarded at once', stopGuarded(w.Events, jellyfinTrigger));
});
test('nowplaying-stop', async check => {
    // nowplaying-stop: when a listener of playbackManager's own stop event fails with something next (its stop
    // info says nextMediaType), Now Playing must not be closed.
    const events = jellyfinEvents();
    let backs = 0;
    const { w } = await setup(['nowplaying-stop'], {
        hash: '#/queue',
        before: win => {
            win.Events = events;
            win.Emby = { Page: { back() { backs++; } } };
            win.document.documentElement.classList.add('layout-mobile');
        }
    });
    const pm = {};
    w.Events.on(pm, 'playbackstop', () => { throw new Error('a listener failed'); });
    w.Events.trigger(pm, 'playbackstop', [{ player: {}, state: {}, nextItem: { Id: 'song2' }, nextMediaType: 'Audio' }]);
    check('bug hunt: nowplaying-stop stays on Now Playing when something plays next (stop info nextMediaType)', backs === 0);
});
test('nowplaying-stop', async check => {
    // Jellyfin's router failing to go back as the fix closes Now Playing (a step the fix takes): every listener ran
    // once, nothing thrown into the code that fired the stop, contained but not counted as closed, the failure listed.
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    s.w.Emby.Page.back = () => { throw new Error('no history'); };
    const player = {}, ran = [];
    s.events.on(player, 'playbackstop', () => ran.push('bar'));
    s.events.on(player, 'playbackstop', () => { ran.push('nowplaying'); throw new Error('x'); });
    s.events.on(player, 'playbackstop', () => ran.push('after'));
    const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
    const failed = s.w.__webClientFixes.failed, details = appliedDetails(s.w, 'nowplaying-stop');
    check('stop: Jellyfin\'s back failing as the fix closes Now Playing: each listener ran once, nothing thrown, contained without "closed Now Playing", the failure listed', !threw && ran.join() === 'bar,nowplaying,after' && details.join() === 'x' && failed.join() === 'could not hook closing Now Playing: no history', threw + ' ' + ran.join() + ' ' + details.join() + ' ' + failed.join(' | '));
});
test('nowplaying-stop', async check => {
    // jellyfin-web's back is async (router/appRouter.js:58): its promise refusing, later, is listed, and no unhandled
    // rejection is left.
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    s.w.Emby.Page.back = async () => { throw new Error('no history yet'); };
    const player = {};
    s.events.on(player, 'playbackstop', () => { throw new Error('x'); });
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
    await wait(10);
    const failed = s.w.__webClientFixes.failed, details = appliedDetails(s.w, 'nowplaying-stop');
    check('stop: Jellyfin\'s async back refusing as the fix closes Now Playing: the failure listed, the count saying only that it asked', failed.join() === 'could not hook closing Now Playing: no history yet' && details.join() === 'x; asked Jellyfin to close Now Playing', failed.join(' | ') + ' ' + details.join());
});
test('nowplaying-stop', async check => {
    // The fix failing after the listeners ran (here the stop's state unreadable to it): each listener ran once (not
    // run again by onTrigger), nothing thrown, the failure listed under a name of its own.
    const s = await npRun(['nowplaying-stop'], { layout: 'desktop' });
    const player = {}, ran = [];
    s.events.on(player, 'playbackstop', () => { ran.push('nowplaying'); throw new Error('x'); });
    s.events.on(player, 'playbackstop', () => ran.push('after'));
    const state = { get NextMediaType() { if (ran.length === 2) { throw new Error('no state'); } return null; } }; // once they ran
    const threw = throws(() => s.events.trigger(player, 'playbackstop', [state]));
    const failed = s.w.__webClientFixes.failed;
    check('stop: the fix failing after the listeners ran: each ran once, nothing thrown, listed as its own', !threw && ran.join() === 'nowplaying,after' && failed.join() === 'could not hook a playbackstop after its listeners: no state', threw + ' ' + ran.join() + ' ' + failed.join(' | '));
});

// Checking and watching
const nowPlaying = (events, player, failing) => {
    events.on(player, 'playbackstop', () => {});
    events.on(player, 'playbackstop', (e, state) => { if (!state.NextMediaType) { if (failing) { const item = undefined; return item.Type; } } });
};
test('nowplaying-stop', async check => {
    const s = await npRun('f=&c=nowplaying-stop');
    const player = {};
    nowPlaying(s.events, player, false);
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
    await wait(30);
    check('stop check: Now Playing got through a stop with nothing next: clean', checksOf(s) === 'nowplaying-stop:clean' && s.backs() === 0, checksOf(s));
    s.events.trigger({ player }, 'playbackstop', [{ player, state: {} }]);
});
test('nowplaying-stop', async check => {
    // A cast video's stop with Now Playing open: remotecontrol.js reads item.Type only when no video plays, so the
    // stop gets through whatever Jellyfin's state; it says nothing either way (review).
    const s = await npRun('f=&c=nowplaying-stop');
    const player = {};
    nowPlaying(s.events, player, false);
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: null, NowPlayingItem: { Id: 'film', MediaType: 'Video' } }]);
    await wait(30);
    check('0.15 stop check: a video\'s stop isn\'t counted as a clean pass', checks(s.posts).length === 0, checksOf(s));
});
test('nowplaying-stop', async check => {
    const s = await npRun('f=&c=nowplaying-stop');
    const player = {};
    nowPlaying(s.events, player, true);
    const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
    await wait(30);
    check('stop check: the failing listener: contained, Now Playing closed, told as the bug', !threw && s.backs() === 1 && checksOf(s) === 'nowplaying-stop:bug' && appliedCount(s.w, 'nowplaying-stop') === 1, checksOf(s));
});
test('nowplaying-stop', async check => {
    const runs = await Promise.all([npRun('f=&c=nowplaying-stop', { layout: 'desktop' }), npRun('f=&c=nowplaying-stop', { hash: '#/home' }), npRun('f=&c=nowplaying-stop')]);
    const player = {};
    nowPlaying(runs[0].events, player, false);
    runs[0].events.trigger(player, 'playbackstop', [{}]);
    nowPlaying(runs[1].events, player, false);
    runs[1].events.trigger(player, 'playbackstop', [{}]);
    const pm = {};
    runs[2].events.on(pm, 'playbackstop', () => {});
    runs[2].events.trigger(pm, 'playbackstop', [{ player, state: {}, nextMediaType: null }]);
    nowPlaying(runs[2].events, player, false);
    runs[2].events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]);
    await wait(30);
    check('stop check: not the situation (computer layout, Now Playing closed, playbackManager\'s own event, a next item): nothing told', runs.every(r => checks(r.posts).length === 0), runs.map(r => checksOf(r)).join(' / '));
});
test('nowplaying-stop', async check => {
    const s = await npRun('f=&w=nowplaying-stop');
    const player = {}, ran = [];
    nowPlaying(s.events, player, true);
    s.events.on(player, 'playbackstop', () => ran.push('after'));
    const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
    await wait(30);
    check('stop watch: Jellyfin\'s own trigger runs as it is (the error goes on), told as the bug', threw && ran.length === 0 && s.backs() === 0 && checksOf(s) === 'nowplaying-stop:bug', checksOf(s));
    let threwAgain = false;
    try { s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]); } catch (e) { threwAgain = true; }
    check('stop watch: from then on the fix is on here', !threwAgain && ran.length === 1 && s.backs() === 1 && modeOf(s.w, 'nowplaying-stop') === 'fix');
});
test('nowplaying-stop', async check => {
    const s = await npRun('f=&w=nowplaying-stop');
    const player = {};
    nowPlaying(s.events, player, false);
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
    await wait(30);
    check('stop watch: a clean stop tells nothing', s.posts.length === 0);
});
test('nowplaying-stop', async check => {
    // nowplaying-stop alone in a browser finds playbackManager itself (no other fix asks for it), so a stop while a
    // video plays, with nothing in the stop's own state saying so (a cast's), isn't taken for a clean pass.
    const s = await npRun('f=&c=nowplaying-stop');
    const pm = fakePm({ isPlayingVideo: () => true });
    s.events.on(pm, 'playbackstart', () => {}); // jellyfin-web subscribing to playbackManager's events
    const player = {};
    nowPlaying(s.events, player, false);
    s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]);
    await wait(30);
    check('0.15 stop check: playbackManager found by this fix alone: a stop while a video plays isn\'t a clean pass', s.w.__webClientFixes.found.playbackManager === true && checks(s.posts).length === 0, checksOf(s));
});
test('nowplaying-stop', async check => {
    // The next episode (autoplay on): playbackManager's onPlaybackChanging clears the player's streamInfo, then fires
    // its own playbackstop inside the play's promise chain, while isPlayingVideo() (currentSrc still set) reads
    // streamInfo.mediaType and throws. 0.15.0.0 and 0.16.0.0 asked it first, so the throw rejected the play: "There
    // was an error processing the request", and no next episode.
    const run = async query => {
        const t = await jellyfinPlayback(query, { hash: '#/queue', before: win => { win.document.documentElement.classList.add('layout-mobile'); } });
        const { w, pm } = t, player = {}, heard = [];
        let moving = false, threw = null;
        nowPlaying(w.Events, player, false);
        w.Events.on(player, 'playbackstop', () => heard.push('player'));
        w.Events.on(pm, 'playbackstop', (e, info) => {
            heard.push('pm:' + info.nextMediaType);
            if (moving || !throws(() => pm.isPlayingVideo())) { return; }
            moving = true;
            // a stop that passes every other test of the situation: playbackManager is asked, and throws
            try { w.Events.trigger(player, 'playbackstop', [{ NextMediaType: null, NowPlayingItem: { MediaType: 'Audio' } }]); } catch (e2) { threw = e2; }
        });
        await pm.play({ items: [filmItem('ep1'), filmItem('ep2')], fullscreen: true });
        await t.started(0);
        t.media.finish(t.lastElement());
        await t.started(1);
        await wait(30);
        const played = pm.messages.length ? 'error dialog: ' + pm.messages.join() : t.startedItems();
        const fellBack = w.__webClientFixes.failed.some(text => /^could not hook the event /.test(text));
        w.close();
        return Object.assign(t, { moving, played, heard, threw, fellBack });
    };
    const [fix, chk] = [await run('f=nowplaying-stop'), await run('f=&c=nowplaying-stop')];
    check('0.16.1 next episode: playbackManager\'s stop while it moves on (isPlayingVideo throwing) doesn\'t stop the play', [fix, chk].every(r => r.moving && r.played === 'ep1,ep2'), fix.played + ' / ' + chk.played);
    check('0.16.1 next episode: every listener heard both stops, nothing thrown, the fix still running them (no fallback)', [fix, chk].every(r => r.heard.join() === 'pm:Video,pm:Video,player' && !r.threw && !r.fellBack), [fix, chk].map(r => r.heard.join() + ':' + r.threw + ':' + r.fellBack).join(' / '));
    check('0.16.1 next episode: isPlayingVideo throwing is not a clean pass (nothing told), nothing counted', checks(chk.posts).length === 0 && !appliedCount(fix.w, 'nowplaying-stop'), checksOf(chk));
});
test('nowplaying-stop', async check => {
    // The shared Events.trigger wrapper: a fix's handler throwing before it dispatched hands the event to Jellyfin's
    // own trigger (here: reading the listeners off the player throws `thrown` once, for the fix's read only).
    const failOnce = async thrown => {
        const s = await npRun('f=nowplaying-stop');
        const player = {}, ran = [];
        s.events.on(player, 'playbackstop', () => ran.push('bar'));
        const list = player._callbacks;
        let reads = 0;
        Object.defineProperty(player, '_callbacks', { get() { if (reads++ === 0) { throw thrown; } return list; }, set() { } });
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        const failed = s.w.__webClientFixes.failed;
        s.w.close();
        return { threw, ran: ran.join(), failed, says: threw + ' ' + ran.join() + ' ' + failed.join(' | ') };
    };
    const plain = await failOnce(new TypeError('not now'));
    check('0.16.1 onTrigger: a handler failing before it dispatched: Jellyfin\'s own trigger runs the event, nothing thrown, the failure listed', !plain.threw && plain.ran === 'bar' && plain.failed.includes('could not hook the event playbackstop: not now'), plain.says);
    // ...and when what it throws can't even be turned into text (an object with no prototype)
    const odd = await failOnce(Object.create(null));
    check('onTrigger: ...a throw that can\'t be read: the event still runs, nothing thrown, listed as unreadable', !odd.threw && odd.ran === 'bar' && odd.failed.includes('could not hook the event playbackstop: an error that can\'t be read'), odd.says);
});
test('nowplaying-stop', async check => {
    // Another playbackstop listener failing (any page, any layout) isn't Now Playing's failure: only a TypeError in
    // its situation is (remotecontrol.js reads item.Type on undefined) (bug review).
    const otherFailure = async (query, opts) => {
        const s = await npRun(query, opts);
        const player = {};
        s.events.on(player, 'playbackstop', () => { throw opts.error || new Error('a plugin\'s listener failed'); });
        try { s.events.trigger(player, 'playbackstop', [opts.state || { NextMediaType: null }]); } catch (e) { s.threw = true; }
        await wait(30);
        return s;
    };
    const runs = await Promise.all([
        otherFailure('f=&w=nowplaying-stop', { layout: 'desktop', error: new TypeError('x is undefined') }),
        otherFailure('f=&w=nowplaying-stop', { hash: '#/home', error: new TypeError('x is undefined') }),
        otherFailure('f=&w=nowplaying-stop', {}),
        otherFailure('f=&c=nowplaying-stop', { layout: 'desktop', error: new TypeError('x is undefined') }),
        otherFailure('f=&c=nowplaying-stop', { state: { NextMediaType: null, NowPlayingItem: { MediaType: 'Video' } }, error: new TypeError('x is undefined') }),
        otherFailure('f=&c=nowplaying-stop', {})
    ]);
    const [watchDesktop, watchHome, watchOther, checkDesktop, checkVideo, checkOther] = runs;
    check('0.15 stop watch: another listener failing (computer layout, away from Now Playing, not a TypeError): not told, still off, the error goes on', [watchDesktop, watchHome, watchOther].every(r => !r.posts.length && r.threw && modeOf(r.w, 'nowplaying-stop') === 'watch'), [watchDesktop, watchHome, watchOther].map(r => checksOf(r) + ':' + r.threw).join(' / '));
    check('0.15 stop check: ...nor told while checking (still contained)', [checkDesktop, checkVideo, checkOther].every(r => !checks(r.posts).length && !r.threw && appliedCount(r.w, 'nowplaying-stop') === 1), [checkDesktop, checkVideo, checkOther].map(r => checksOf(r)).join(' / '));
});
// Another plugin's local player, and Jellyfin's audio player, for the tests below.
test('nowplaying-stop', async check => {
    // Another plugin's player stopping in the bug's situation (Now Playing open in the phone layout, a listener of its
    // stop failing as Now Playing's does), and playbackManager's stop naming it failing a listener: left to the
    // trigger as it is in every mode (that plugin guards its own): the error goes on, nothing contained, closed or
    // told. Jellyfin's audio player stopping the same way on that page is still the fix's.
    const run = async query => {
        const s = await npRun(query);
        const other = otherPlayer(), audio = htmlAudioPlayer(), pm = {};
        nowPlaying(s.events, other, true);
        s.events.on(pm, 'playbackstop', (e, info) => { if (info.player === other) { throw new TypeError('x is undefined'); } });
        const threw = [[other, [{ NextMediaType: null }]], [pm, [{ player: other, state: {} }]]].map(([obj, args]) => {
            try { s.events.trigger(obj, 'playbackstop', args); return false; } catch (e) { return true; }
        });
        await wait(30);
        const r = { threw, otherPosts: checksOf(s), otherApplied: appliedCount(s.w, 'nowplaying-stop'), otherBacks: s.backs() };
        nowPlaying(s.events, audio, true);
        try { s.events.trigger(audio, 'playbackstop', [{ NextMediaType: null }]); } catch (e) { r.audioThrew = true; }
        await wait(30);
        Object.assign(r, { posts: checksOf(s), applied: appliedCount(s.w, 'nowplaying-stop'), backs: s.backs() });
        s.w.close();
        return r;
    };
    const [fix, chk, watch] = await Promise.all(['f=nowplaying-stop', 'f=&c=nowplaying-stop', 'f=&w=nowplaying-stop'].map(run));
    check('stop: another plugin\'s player\'s stop, its own and playbackManager\'s: the trigger as it is (the error goes on), nothing contained, closed or told, in every mode', [fix, chk, watch].every(r => r.threw.join() === 'true,true' && !r.otherPosts && !r.otherApplied && !r.otherBacks), JSON.stringify([fix, chk, watch]));
    check('stop: ...Jellyfin\'s audio player\'s stop on that page: contained and Now Playing closed (on), the bug told (checking, watching)', !fix.audioThrew && fix.applied === 1 && fix.backs === 1 && !chk.audioThrew && chk.posts === 'nowplaying-stop:bug' && chk.applied === 1 && watch.audioThrew && watch.posts === 'nowplaying-stop:bug', JSON.stringify([fix, chk, watch]));
});
test('nowplaying-stop', async check => {
    // Every one of Jellyfin's own local players (jellyfin-web's, Jellyfin Desktop's, and the Android, iOS and Xbox
    // apps' own) stopping with Now Playing open in the phone layout: the failing listener contained and Now Playing
    // closed, as for jellyfin-web's audio player (review: the iOS and Xbox apps' players were left out at first).
    const ids = ['htmlaudioplayer', 'htmlvideoplayer', 'photoplayer', 'bookplayer', 'pdfplayer', 'comicsplayer', 'youtubeplayer',
        'mpvaudioplayer', 'mpvvideoplayer', 'exoplayer', 'externalplayer', 'expoaudioplayer', 'expovideoplayer',
        'uwpmediaplayervideoplayer', 'uwpvlcvideoplayer'];
    const runs = await Promise.all(ids.map(async id => {
        const s = await npRun('f=nowplaying-stop');
        const player = { id, name: id, isLocalPlayer: true };
        nowPlaying(s.events, player, true);
        const threw = throws(() => s.events.trigger(player, 'playbackstop', [{ NextMediaType: null }]));
        await wait(30);
        const r = { id, threw, applied: appliedCount(s.w, 'nowplaying-stop'), backs: s.backs() };
        s.w.close();
        return r;
    }));
    const missed = runs.filter(r => r.threw || r.applied !== 1 || r.backs !== 1);
    check('stop: each of Jellyfin\'s own players\' stops contained and Now Playing closed, the iOS and Xbox apps\' too', !missed.length, JSON.stringify(missed));
});
test('nowplaying-stop', async check => {
    // Another plugin guarding its own player's playbackstop with a wrapper of Events.trigger of its own (it runs that
    // stop's listeners each on its own), put there before this script's or after it: its player's stops reach its
    // guard, whichever wrapped first, and Jellyfin's audio player's stop is still this fix's.
    const guard = (events, other, guarded) => {
        const before = events.trigger;
        events.trigger = function (obj, type, args) {
            const info = args && args[0];
            if (type !== 'playbackstop' || (obj !== other && !(info && info.player === other))) { return before.apply(this, arguments); }
            guarded.push(obj === other ? 'own' : 'playbackManager\'s');
            ((obj._callbacks || {})[type] || []).slice(0).forEach(fn => { try { fn.apply(obj, [{ type }].concat(args)); } catch (e) { /* its own guard */ } });
            return undefined;
        };
    };
    const run = async first => {
        const events = jellyfinEvents(), other = otherPlayer(), audio = htmlAudioPlayer(), pm = {}, guarded = [], heard = [];
        if (first) { guard(events, other, guarded); }
        const s = await setup(['nowplaying-stop'], { hash: '#/queue', events: events, before: win => { win.Emby = { Page: { back() {} } }; } });
        s.doc.documentElement.classList.add('layout-mobile');
        await wait(50);
        if (!first) { guard(events, other, guarded); }
        nowPlaying(events, other, true);
        events.on(other, 'playbackstop', () => heard.push('own'));
        events.on(pm, 'playbackstop', () => heard.push('playbackManager\'s'));
        nowPlaying(events, audio, true);
        const threw = throws(() => {
            events.trigger(other, 'playbackstop', [{ NextMediaType: null }]);
            events.trigger(pm, 'playbackstop', [{ player: other, state: {} }]);
            events.trigger(audio, 'playbackstop', [{ NextMediaType: null }]);
        });
        const r = { guarded: guarded.join(), heard: heard.join(), threw, applied: appliedDetails(s.w, 'nowplaying-stop') };
        s.w.close();
        return r;
    };
    const [first, after] = await Promise.all([run(true), run(false)]);
    check('stop: another plugin\'s guard of Events.trigger, put there before this script\'s or after: its player\'s stops reach it, every listener heard them, nothing thrown', [first, after].every(r => r.guarded === 'own,playbackManager\'s' && r.heard === 'own,playbackManager\'s' && !r.threw), JSON.stringify([first, after]));
    check('stop: ...and only Jellyfin\'s audio player\'s stop was this fix\'s, in either order', [first, after].every(r => r.applied.length === 1), JSON.stringify([first, after]));
});
