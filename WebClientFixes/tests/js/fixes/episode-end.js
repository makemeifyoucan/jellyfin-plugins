// ================================================================ episode-end (jellyfin-desktop #634)
'use strict';
const {
    appliedCount, checks, checksOf, filmItem, jellyfinPlayback, logDetail, modeOf, settle, test, until, viewEvent, wait
} = require('../shared');

// An episode playing on the video page (#videoOsdPage) in Jellyfin Desktop, with jellyfin-web's playbackManager and
// players (jellyfinPlayback), "Play next episode automatically" off unless opts.autoplay. The player is a stand-in for
// the app's mpv player (mpvVideoPlayer.js): jellyfin-web's video player, but for its currentSrc(), empty once it has
// ended or stopped (just after its stop event).
// The page (12.4's apps/legacy/controllers/playback/video/index.js) goes back at a stop unless the next item is a
// video (554-563), and as it closes (viewbeforehide) stops the player if playbackManager.isPlayingVideo()
// (1591-1601); then the router shows the next page (viewhide). opts.fixed: a Jellyfin whose page stops the player if
// it is on an item at all; opts.fixedAtEnd: one that lets go of an ended player at once when nothing plays next.
// opts.html: jellyfin-web's own video player (mpv off in the app); opts.keepsSrc: an mpv player whose currentSrc()
// survives the end, as the html one's does; opts.other: another plugin's player, otherwise like mpv's.
// opts.app false: a browser (no window.jmpInfo). opts.start: the first episode played, of three.
const EPISODES = [1, 2, 3].map(n => Object.assign(filmItem('ep' + n), { Name: 'Episode ' + n, Type: 'Episode' }));
const mpvPlayer = (player, element, keepsSrc) => {
    const { play, stop, currentSrc } = player;
    let ended = false;
    const end = () => { ended = !keepsSrc; };
    return Object.assign(player, {
        play(options) {
            ended = false;
            return play.call(player, options).then(() => { element().addEventListener('ended', end); });
        },
        stop(destroy) {
            const stopped = stop.call(player, destroy);
            end();
            return stopped;
        },
        currentSrc: () => (ended ? null : currentSrc())
    });
};
const episodeSetup = async (query, opts = {}) => {
    const original = {};
    let player = null, destroys = 0;
    const s = await jellyfinPlayback(query, {
        pm: { nextEpisodeAutoPlay: !!opts.autoplay },
        hash: '#/video',
        before: win => { if (opts.app !== false) { win.jmpInfo = { settings: {} }; } },
        players: ({ audio, video, another }) => {
            player = opts.html ? video : mpvPlayer(another(opts.other ? 'otherplayer' : 'mpvvideoplayer', 'video'), () => s.lastElement(), opts.keepsSrc);
            const destroy = player.destroy;
            player.destroy = () => { destroys++; destroy.call(player); };
            return [audio, player];
        },
        made: pm => { Object.assign(original, { nextTrack: pm.nextTrack, previousTrack: pm.previousTrack }); }
    });
    const { w, doc, pm } = s, Ev = w.Events;
    const view = doc.createElement('div');
    view.id = 'videoOsdPage';
    view.className = 'page libraryPage';
    doc.body.appendChild(view);
    const onViewHideStopPlayback = () => {
        if (opts.fixed ? !!pm.currentItem(player) : typeof pm.isPlayingVideo === 'function' && pm.isPlayingVideo()) {
            view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
            pm.stop(player);
        }
    };
    // Leaving the page: the router's change of URL, then viewManager's events from the old view (from: another page).
    const leave = (from = view) => {
        if (from === view) {
            if (view.classList.contains('hide')) { return; }
            w.history.pushState(null, '', '#/details?id=ep1');
        }
        viewEvent(from, 'viewbeforehide');
        viewEvent(from, 'viewhide');
        if (from === view) { view.classList.add('hide'); }
    };
    const onPageStop = (e, state) => {
        if (state.NextMediaType !== 'Video') {
            view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
            leave();
        }
    };
    const onPageStart = () => { // enableStopOnBack (1603-1609)
        view.removeEventListener('viewbeforehide', onViewHideStopPlayback);
        if (pm.isPlayingVideo(player)) { view.addEventListener('viewbeforehide', onViewHideStopPlayback); }
    };
    Ev.on(player, 'playbackstop', onPageStop);
    Ev.on(player, 'playbackstart', onPageStart);
    view.addEventListener('viewbeforehide', () => { // releaseCurrentPlayer (609-624)
        Ev.off(player, 'playbackstop', onPageStop);
        Ev.off(player, 'playbackstart', onPageStart);
    });
    if (opts.fixedAtEnd) {
        Ev.on(pm, 'playbackstop', () => {
            w.Promise.resolve().then(() => {
                player.streamInfo = null;
                player.destroy();
                pm._currentPlayer = null;
                Ev.trigger(pm, 'playerchange', [null, null, player]);
            });
        });
    }
    await pm.play({ items: EPISODES, startIndex: opts.start || 0, fullscreen: true });
    await s.started(0);
    return Object.assign(s, {
        player, original, leave,
        left: () => view.classList.contains('hide'), // the video page closed
        destroys: () => destroys,
        end: () => s.media.finish(s.lastElement()),
        leftovers: () => [doc.querySelector('.videoPlayerContainer') ? 'container' : '', doc.body.classList.contains('hide-scroll') ? 'hide-scroll' : '', pm._currentPlayer === player ? 'current' : ''].filter(Boolean).join(),
        count: () => appliedCount(w, 'episode-end'),
        playing: () => (pm.currentItem(player) || {}).Id,
        // another page of viewManager's, in the document
        otherPage: () => { const page = doc.createElement('div'); page.className = 'page'; doc.body.appendChild(page); return page; }
    });
};
test('episode-end', async check => {
    const e = await episodeSetup(['episode-end']);
    check('episode-end: the episode plays in the desktop app\'s player', e.leftovers() === 'container,hide-scroll,current' && e.player.currentSrc() !== null);
    e.end();
    await wait(10);
    check('episode-end: it ends with the next one queued, autoplay off: the video page stays, the player kept (as Jellyfin has it)', !e.left() && e.leftovers() === 'container,hide-scroll,current' && e.player.currentSrc() === null && e.playing() === 'ep1' && e.count() === 0, e.leftovers());
    e.leave();
    await wait(10);
    check('episode-end: Back: the player is stopped, destroyed and dropped, as in browsers', e.leftovers() === '' && e.destroys() >= 1 && e.pm._currentPlayer === null, e.leftovers());
    check('episode-end: ...through playbackManager.stop (its second stop report, as jellyfin-web\'s own stop sends in browsers)', e.stoppedItems() === 'ep1,ep1' && e.pm.stopCalls === 1, e.stoppedItems());
    check('episode-end: ...counted once', e.count() === 1 && logDetail(e.w, 0) === 'stopped the player an ended episode left behind after the video page closed', JSON.stringify(e.w.__webClientFixes.log));
    e.leave(e.otherPage());
    await wait(10);
    check('episode-end: ...and that is all: nothing more on later page changes', e.count() === 1);
});
test('episode-end', async check => {
    // Another plugin's player in the desktop app, its video ending with the next one queued and still current as the
    // video page closes (its currentSrc emptied, as mpv's is): that plugin's to stop; nothing done or judged here.
    const runs = await Promise.all([episodeSetup(['episode-end'], { other: true }), episodeSetup('f=&c=episode-end', { other: true })]);
    for (const e of runs) {
        e.end();
        e.leave();
    }
    await wait(10);
    const [on, checked] = runs;
    check('episode-end: another plugin\'s player left current after Back: not stopped, nothing counted', on.leftovers() === 'container,hide-scroll,current' && on.destroys() === 0 && on.count() === 0, on.leftovers());
    check('episode-end check: ...nor judged', !checks(checked.posts).length && checked.count() === 0 && checked.leftovers() === 'container,hide-scroll,current', checksOf(checked) + ' ' + checked.leftovers());
});
test('episode-end', async check => {
    const e = await episodeSetup([]);
    e.end();
    e.leave();
    await wait(10);
    check('episode-end: off: after Back the player stays current, its container and hide-scroll left (the bug)', e.leftovers() === 'container,hide-scroll,current' && e.destroys() === 0 && e.stoppedItems() === 'ep1', e.leftovers());
    check('episode-end: off: playbackManager\'s nextTrack left alone', e.pm.nextTrack === e.original.nextTrack);
});
test('episode-end', async check => {
    // (12.4 reports the ended episode's stop once more as the next one starts: playbackmanager.js 3639-3641)
    const e = await episodeSetup(['episode-end'], { autoplay: true });
    e.end();
    await e.started(1);
    check('episode-end: autoplay on: the next episode plays on the same page', !e.left() && e.playing() === 'ep2' && e.player.currentSrc() !== null && e.pm.nextTrack !== e.original.nextTrack);
    e.leave();
    await wait(10);
    check('episode-end: ...Back stops it the way Jellyfin does, the fix not stepping in', e.leftovers() === '' && e.count() === 0 && e.stoppedItems() === 'ep1,ep1,ep2', e.leftovers() + ' ' + e.stoppedItems());
});
test('episode-end', async check => {
    // The next episode asked for after the end, autoplay off: the up-next prompt's Start now and the page's Next button
    // call playbackManager.nextTrack(player); Previous, previousTrack.
    // leaveDuring: the page closed with that play on its way (the ended episode still on the player), then the play let
    // go on; whether it was still waiting once the page had closed.
    const leaveDuring = async (t, name) => {
        t.end();
        t.pm.hold('precheck');
        t.pm[name](t.player);
        await until(() => t.pm.held('precheck') === 1, 30000);
        t.leave();
        await settle();
        const waiting = t.pm.held('precheck') === 1;
        t.pm.release('precheck');
        await t.started(1);
        return waiting;
    };
    const e = await episodeSetup(['episode-end']);
    e.end();
    e.pm.nextTrack(e.player);
    await e.started(1);
    e.leave();
    await wait(10);
    check('episode-end: Next after the end: the next episode plays, and Back stops it as Jellyfin does', e.stoppedItems() === 'ep1,ep1,ep2' && e.leftovers() === '' && e.count() === 0, e.stoppedItems());
    e.w.close();
    const slow = await episodeSetup(['episode-end']);
    const nextWaiting = await leaveDuring(slow, 'nextTrack');
    check('episode-end: Next, then Back before it has started: left alone, and the next episode plays', nextWaiting && slow.count() === 0 && slow.destroys() === 0 && slow.playing() === 'ep2' && slow.leftovers() === 'container,hide-scroll,current', slow.leftovers());
    slow.w.close();
    const prev = await episodeSetup(['episode-end'], { start: 1 });
    const previousWaiting = await leaveDuring(prev, 'previousTrack');
    check('episode-end: Previous, then Back before it has started: left alone too', previousWaiting && prev.count() === 0 && prev.playing() === 'ep1' && prev.destroys() === 0, prev.playing());
    prev.w.close();
    // Previous on the first episode plays nothing (playbackManager has none before it): Back still stops the player.
    const first = await episodeSetup(['episode-end']);
    first.end();
    first.pm.previousTrack(first.player);
    first.leave();
    await wait(10);
    check('episode-end: Previous on the first episode (nothing plays), then Back: the ended player still stopped', first.leftovers() === '' && first.count() === 1, first.leftovers());
});
test('episode-end', async check => {
    const runs = await Promise.all([episodeSetup('f=&c=episode-end', { keepsSrc: true }), episodeSetup('f=&c=episode-end')]);
    const [fixedApp, dropped] = runs;
    fixedApp.end();
    fixedApp.leave();
    // Jellyfin drops the ended player as the page closes, but leaves its container and hide-scroll
    dropped.end();
    dropped.doc.getElementById('videoOsdPage').addEventListener('viewbeforehide', () => { dropped.pm._currentPlayer = null; });
    dropped.leave();
    await wait(10);
    check('episode-end check: the app\'s player keeping its source at the end (jellyfin-web stops it itself): a clean pass', checksOf(fixedApp) === 'episode-end:clean' && fixedApp.leftovers() === '' && fixedApp.count() === 0, checksOf(fixedApp) + ' ' + fixedApp.leftovers());
    check('episode-end check: the player dropped with its container left: no clean pass', !checks(dropped.posts).includes('episode-end:clean'), checksOf(dropped) + ' ' + dropped.leftovers());
});
test('episode-end', async check => {
    const e = await episodeSetup(['episode-end'], { start: 2 });
    e.end();
    await wait(10);
    check('episode-end: the last episode ends: the page goes back and Jellyfin destroys the player itself, the fix not stepping in', e.left() && e.leftovers() === '' && e.count() === 0, e.leftovers());
    e.w.close();
    const other = await episodeSetup(['episode-end']);
    other.end();
    other.leave(other.otherPage());
    await wait(10);
    check('episode-end: another page closing leaves the ended player alone', other.leftovers() === 'container,hide-scroll,current' && other.count() === 0);
    other.leave();
    await wait(10);
    check('episode-end: ...the video page closing then stops it', other.leftovers() === '' && other.count() === 1);
});
test('episode-end', async check => {
    const html = await episodeSetup('f=&c=episode-end', { html: true });
    html.end();
    await wait(10);
    check('episode-end: jellyfin-web\'s html player (mpv off in the app): its source survives the end', html.player.currentSrc() !== null && html.leftovers() === 'container,hide-scroll,current');
    html.leave();
    await wait(10);
    check('episode-end: ...Jellyfin stops it as the page closes, the fix not stepping in, and nothing reported', html.leftovers() === '' && html.count() === 0 && checks(html.posts).length === 0, checksOf(html));
    html.w.close();
    const browser = await episodeSetup(['episode-end'], { app: false });
    browser.end();
    browser.leave();
    await wait(10);
    check('episode-end: not the desktop app (no window.jmpInfo): nothing installed', browser.leftovers() === 'container,hide-scroll,current' && browser.count() === 0 && browser.pm.nextTrack === browser.original.nextTrack && browser.pm.previousTrack === browser.original.previousTrack);
});
test('episode-end', async check => {
    const e = await episodeSetup('f=&c=episode-end');
    e.end();
    e.leave();
    await wait(10);
    check('episode-end check: the ended player still current after the page closed is the bug, and it is stopped', checksOf(e) === 'episode-end:bug' && e.leftovers() === '' && e.count() === 1, checksOf(e));
    check('episode-end check: ...naming what was left', /stayed current after the video page closed \(its container, hide-scroll left\)$/.test((e.w.__webClientFixes.checks[0] || {}).detail), JSON.stringify(e.w.__webClientFixes.checks));
});
test('episode-end', async check => {
    const runs = await Promise.all([episodeSetup('f=&c=episode-end', { fixed: true }), episodeSetup('f=&c=episode-end', { fixedAtEnd: true })]);
    for (const e of runs) {
        e.end();
        await wait(0);
        e.leave();
    }
    await wait(10);
    check('episode-end check: a Jellyfin that stops the ended player as the page closes, or destroys it at the end: a clean pass, nothing done', runs.every(e => checksOf(e) === 'episode-end:clean' && e.leftovers() === '' && e.count() === 0), runs.map(e => checksOf(e) + '/' + e.leftovers()).join(' '));
});
test('episode-end', async check => {
    const e = await episodeSetup('f=&w=episode-end');
    e.end();
    e.leave();
    await wait(10);
    check('episode-end watch: the bug reported, the fix back on, and the player stopped', checksOf(e) === 'episode-end:bug' && modeOf(e.w, 'episode-end') === 'fix' && e.leftovers() === '' && e.count() === 1, checksOf(e));
    e.w.close();
    const fixed = await episodeSetup('f=&w=episode-end', { fixed: true });
    fixed.end();
    fixed.leave();
    await wait(10);
    check('episode-end watch: a Jellyfin that stops it itself: nothing reported or done, still watching', checks(fixed.posts).length === 0 && modeOf(fixed.w, 'episode-end') === 'watch' && fixed.leftovers() === '' && fixed.count() === 0);
});
test('episode-end', async check => {
    // A playbackManager without what the fix asks of it, and a stop that fails: the page carries on.
    const e = await episodeSetup(['episode-end']);
    e.end();
    delete e.pm.isPlayingVideo;
    e.leave();
    await wait(10);
    check('episode-end: no isPlayingVideo to ask: left as it is, quietly', e.count() === 0 && e.leftovers() === 'container,hide-scroll,current');
    e.w.close();
    const failing = await episodeSetup(['episode-end']);
    failing.end();
    failing.pm.stop = () => { throw new Error('stop failed'); };
    failing.leave();
    await wait(10);
    check('episode-end: a stop that throws: counted as tried, saying the player stayed', failing.count() === 1 && /\(it stayed current\)$/.test(logDetail(failing.w, 0)), JSON.stringify(failing.w.__webClientFixes.log));
});
test('episode-end', async check => {
    // A page in a layout of its own (the dashboard's, a plugin page): React takes the old layout's views, the video
    // page among them, out of the document before viewManager closes it, so the page's viewbeforehide never reaches
    // the document (app-fullscreen's review). The page was shown as viewManager shows it (viewbeforeshow).
    const runs = await Promise.all([episodeSetup(['episode-end']), episodeSetup('f=&c=episode-end'), episodeSetup(['episode-end'])]);
    const [e, checked, unshown] = runs;
    runs.forEach(s => {
        const page = s.doc.getElementById('videoOsdPage');
        if (s !== unshown) { viewEvent(page, 'viewbeforeshow'); }
        s.end();
    });
    await wait(10);
    runs.forEach(s => { s.doc.getElementById('videoOsdPage').remove(); s.leave(); });
    await wait(10);
    check('episode-end: the video page closing out of the document: the player stopped, counted', e.leftovers() === '' && e.count() === 1 && e.pm._currentPlayer === null, e.leftovers());
    check('episode-end check: ...told as the bug', checksOf(checked) === 'episode-end:bug', checksOf(checked));
    check('episode-end: ...heard on the page from when it is shown (one never shown, as the fake\'s others, isn\'t heard there)', unshown.count() === 0 && unshown.leftovers() === 'container,hide-scroll,current', unshown.leftovers());
});
