// ================================================================ app-fullscreen (jellyfin-android #1133, #1850)
'use strict';
const {
    appliedCount, buggyPm, checks, checksOf, fakePm, jellyfinEvents, logDetail, modeOf, setup, test, throws, viewEvent,
    wait
} = require('../shared');

// The Android app's NativeShell (nativeshell.js): enableFullscreen / disableFullscreen, which make the app
// fullscreen and landscape, and back. jellyfin-web 12.x's views (viewContainer.js, viewManager.js), as it changes
// pages: the router changes the URL (s.go's how: 'push', its history.pushState; 'replace', replaceState; 'back',
// history.back(); 'link', a link setting the hash), then viewContainer puts the next view in .mainAnimatedPages (Back:
// shows again the one it kept) and viewManager fires viewbeforehide (bubbling) on the view it leaves, makes the new
// view's controller, hides the other views (class 'hide') and fires viewhide on the one left. A React page (o.react:
// Page.tsx) fires both through viewManager.hideView() instead, which hides the view left and keeps none current.
// o.layout: a page in a layout of its own (the dashboard's), whose AppBody takes the place of the old layout's, its
// views going out of the document before viewManager closes the one left. s.openVideo(): the router's way to the
// video page (#videoOsdPage), whose controller calls shell.enableFullscreen() as it is made; o.playing: a video still
// plays as it closes, so its onViewHideStopPlayback (added at the start of playback, after that) gives fullscreen back.
const shellSetup = async (query, opts = {}) => {
    const calls = [];
    const pm = fakePm();
    const shell = () => ({ enableFullscreen() { calls.push('on'); }, disableFullscreen() { calls.push('off'); } });
    const s = await setup(query, {
        hash: opts.hash || '#/details?id=1',
        before: win => {
            win.Events = jellyfinEvents();
            win.NavigationHelper = { playbackManager: pm };
            if (!opts.webos) { win.NativeInterface = { disableFullscreen() {} }; }
            if (!opts.shellLater) { win.NativeShell = shell(); }
        }
    });
    if (opts.shellLater) {
        if (opts.emptyFirst) { s.w.NativeShell = null; } // an empty value first, the shell after it
        s.w.NativeShell = shell();
    }
    const { w, doc } = s;
    const newPages = () => {
        const el = doc.createElement('div');
        el.className = 'mainAnimatedPages';
        doc.body.appendChild(el);
        return el;
    };
    let pages = newPages();
    const newView = (o = {}) => {
        const view = doc.createElement('div');
        if (o.video) {
            view.id = 'videoOsdPage';
            view.setAttribute('data-type', 'video-osd');
        }
        view.className = 'page libraryPage mainAnimatedPage';
        pages.appendChild(view);
        return view;
    };
    let current = newView();
    const kept = [current]; // the views Back shows again, as the history has them
    s.go = async (hash, how = 'link', o = {}) => {
        if (how === 'push') { w.history.pushState(null, '', hash); }
        if (how === 'replace') { w.history.replaceState(null, '', hash); }
        if (how === 'back') { w.history.back(); }
        if (how === 'link') { w.location.hash = hash; }
        await wait(10); // React Router renders the route; the view's controller and html load
        if (o.layout) {
            pages.remove();
            pages = newPages();
            kept.length = 0;
        }
        const last = current;
        if (o.react) {
            if (last) {
                viewEvent(last, 'viewbeforehide');
                viewEvent(last, 'viewhide');
                last.classList.add('hide');
            }
            current = null;
        } else {
            if (how === 'back' || how === 'replace') { kept.pop(); }
            const restored = how === 'back' ? kept[kept.length - 1] : null;
            const view = restored || newView(o);
            if (!restored) { kept.push(view); }
            if (last) { viewEvent(last, 'viewbeforehide'); }
            if (!restored && o.video) { // video/index.js, as viewManager makes the page's controller
                w.NativeShell.enableFullscreen();
                if (o.playing) { view.addEventListener('viewbeforehide', () => w.NativeShell.disableFullscreen()); }
            }
            [...pages.children].forEach(v => { v.classList.toggle('hide', v !== view); });
            if (last) { viewEvent(last, 'viewhide'); }
            current = view;
        }
        await wait(20);
    };
    s.openVideo = (o = {}) => s.go('#/video', 'push', Object.assign({ video: true }, o));
    s.calls = calls;
    s.pm = pm;
    return s;
};
test('app-fullscreen', async check => {
    // LG's webOS app has a NativeShell with the same two functions and no NativeInterface: left alone (review).
    const s = await shellSetup('f=&w=app-fullscreen', { webos: true });
    await s.openVideo();
    await s.go('#/home', 'push', { react: true });
    await wait(1200);
    check('0.15 fullscreen: LG\'s webOS shell isn\'t hooked: nothing reported, nothing done', s.calls.join() === 'on' && !checks(s.posts).length && !s.w.NativeShell.__wcfFullscreen, s.calls.join() + ' ' + checksOf(s));
});
test('app-fullscreen', async check => {
    const s = await shellSetup(['app-fullscreen']);
    await s.openVideo();
    await s.go('#/details?id=1', 'back'); // the video ended: the page goes back (appRouter.back) without giving fullscreen back
    await wait(1100);
    check('fullscreen: the video page left still fullscreen: the app is taken out of it', s.calls.join() === 'on,off' && appliedCount(s.w, 'app-fullscreen') === 1 && /video page was left/.test(logDetail(s.w, 0)), s.calls.join());
    await s.openVideo();
    s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Living Room TV', isLocalPlayer: false }]);
    await wait(1100);
    check('fullscreen: playback moved to a Chromecast: out of fullscreen, still on the page', s.calls.join() === 'on,off,on,off' && /moved to Living Room TV/.test(logDetail(s.w, 1)) && s.w.location.hash === '#/video', s.calls.join());
    await s.go('#/details?id=1', 'back');
    await wait(1100);
    check('fullscreen: ...the page left after that: nothing more to do', s.calls.join() === 'on,off,on,off' && appliedCount(s.w, 'app-fullscreen') === 2, s.calls.join());
    await s.openVideo({ playing: true });
    s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Html Video Player', isLocalPlayer: true }]);
    await wait(1100);
    check('fullscreen: another local player: left alone', s.calls.join() === 'on,off,on,off,on', s.calls.join());
    await s.go('#/details?id=1', 'back'); // Back while a video plays: Jellyfin gives it back as the page closes
    await wait(1100);
    check('fullscreen: given back by Jellyfin: nothing more done', s.calls.join() === 'on,off,on,off,on,off' && appliedCount(s.w, 'app-fullscreen') === 2, s.calls.join());
});
test('app-fullscreen', async check => {
    // The fix's step before the app's enableFullscreen failing (the page unreadable): the app still goes fullscreen,
    // the failure listed.
    const s = await shellSetup(['app-fullscreen']);
    s.doc.querySelector = () => { throw new Error('no page'); };
    const threw = throws(() => s.w.NativeShell.enableFullscreen());
    delete s.doc.querySelector;
    const failed = s.w.__webClientFixes.failed;
    check('fullscreen: the fix failing before enableFullscreen: the app still goes fullscreen, nothing thrown, the failure listed', !threw && s.calls.join() === 'on' && failed.includes('could not hook enableFullscreen: no page'), threw + ' ' + s.calls.join() + ' ' + failed.join(' | '));
});
test('app-fullscreen', async check => {
    const s = await shellSetup(['app-fullscreen'], { shellLater: true });
    await s.openVideo();
    await wait(1100);
    check('fullscreen: the app\'s shell set after this script is hooked; fullscreen on its own page left alone', s.calls.join() === 'on' && s.w.NativeShell.__wcfFullscreen === true);
    await s.go('#/details?id=1', 'back');
    await wait(1100);
    check('fullscreen: ...and given back once that page is left', s.calls.join() === 'on,off');
});
test('app-fullscreen', async check => {
    const s = await shellSetup(['app-fullscreen'], { shellLater: true, emptyFirst: true });
    await s.openVideo();
    await wait(1100);
    await s.go('#/details?id=1', 'back');
    await wait(1100);
    check('fullscreen: a shell set after an empty value (null) first is still hooked', s.w.NativeShell.__wcfFullscreen === true && s.calls.join() === 'on,off', s.calls.join());
});
test('app-fullscreen', async check => {
    // The book reader asks the app for fullscreen itself where the browser can't give it (BookOsd.tsx, in a dialog
    // over the item's page: no view of viewManager's), and gives it back as it closes: neither its fullscreen kept
    // nor given back says anything about the video page (bug review). Not even with an earlier video page still in
    // the document, hidden (viewManager keeps up to three views), playback then moving to a Chromecast.
    const reader = async (query, o = {}) => {
        const s = await shellSetup(query, { hash: '#/details?id=2' });
        if (o.watchedFirst) {
            await s.openVideo({ playing: true });
            await s.go('#/details?id=2', 'back');
            await wait(1100);
        }
        s.w.NativeShell.enableFullscreen();
        if (o.watchedFirst) { s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Living Room TV', isLocalPlayer: false }]); }
        await s.go('#/home', 'push', { react: true });
        if (o.givesBack) { s.w.NativeShell.disableFullscreen(); }
        await wait(1100);
        return s;
    };
    const runs = await Promise.all([reader(['app-fullscreen']), reader('f=&c=app-fullscreen'), reader('f=&w=app-fullscreen'), reader('f=&c=app-fullscreen', { givesBack: true }), reader('f=&c=app-fullscreen', { watchedFirst: true })]);
    const [on, checked, watched, gaveBack, hidden] = runs;
    check('0.15 fullscreen: the book reader\'s fullscreen isn\'t this bug\'s: left as it is', on.calls.join() === 'on' && !appliedCount(on.w, 'app-fullscreen'), on.calls.join());
    check('0.15 fullscreen check: ...nothing told when it stays (no bug), nor when the reader gives it back (no clean pass)', !checks(checked.posts).length && !checks(watched.posts).length && modeOf(watched.w, 'app-fullscreen') === 'watch' && !checks(gaveBack.posts).length, [checked, watched, gaveBack].map(r => checksOf(r)).join(' / '));
    check('fullscreen: the book reader with an earlier video page hidden in the document: still left as it is', hidden.doc.querySelectorAll('#videoOsdPage.hide').length === 1 && hidden.calls.join() === 'on,off,on' && !appliedCount(hidden.w, 'app-fullscreen') && checksOf(hidden) === 'app-fullscreen:clean', hidden.calls.join() + ' ' + checksOf(hidden));
});
test('app-fullscreen', async check => {
    // However the video page is left, viewManager closes it: the router's history.pushState (a link button) or
    // replaceState, Back (popstate), a plain link (the hash), or a React page's viewManager.hideView() (bug review).
    const leave = async (query, how, o) => {
        const s = await shellSetup(query);
        await s.openVideo();
        if (how !== 'stay') { await s.go('#/details?id=1', how, o); }
        await wait(1100);
        return s;
    };
    const runs = await Promise.all([leave(['app-fullscreen'], 'push'), leave(['app-fullscreen'], 'replace'), leave(['app-fullscreen'], 'back'), leave(['app-fullscreen'], 'link'), leave(['app-fullscreen'], 'push', { react: true }), leave('f=&c=app-fullscreen', 'push'), leave(['app-fullscreen'], 'stay')]);
    const [push, replace, back, link, react, checked, stay] = runs;
    check('0.15 fullscreen: the video page left through the router\'s pushState: given back', push.calls.join() === 'on,off' && appliedCount(push.w, 'app-fullscreen') === 1 && push.w.location.hash === '#/details?id=1', push.calls.join());
    check('0.15 fullscreen: ...through replaceState, Back and a link, too', replace.calls.join() === 'on,off' && back.calls.join() === 'on,off' && link.calls.join() === 'on,off', [replace, back, link].map(r => r.calls.join()).join(' / '));
    check('fullscreen: ...and for a React page (viewManager.hideView)', react.calls.join() === 'on,off', react.calls.join());
    check('0.15 fullscreen check: ...and told as the bug', checksOf(checked) === 'app-fullscreen:bug', checksOf(checked));
    check('0.15 fullscreen: still on the video page: left alone', stay.calls.join() === 'on', stay.calls.join());
    check('fullscreen: the router\'s history.pushState and replaceState left as they are', runs.every(r => !Object.prototype.hasOwnProperty.call(r.w.history, 'pushState') && !Object.prototype.hasOwnProperty.call(r.w.history, 'replaceState')));
});
test('app-fullscreen', async check => {
    // A page in a layout of its own (the dashboard's: Back to it after a video started there with "Play on", say):
    // React takes the old layout's views, the video page among them, out of the document before viewManager closes
    // it, so the page's viewbeforehide never reaches the document (bug review).
    const runs = await Promise.all([shellSetup(['app-fullscreen']), shellSetup('f=&c=app-fullscreen'), shellSetup('f=&c=app-fullscreen')]);
    const [on, checked, playing] = runs;
    await Promise.all([on.openVideo(), checked.openVideo(), playing.openVideo({ playing: true })]);
    await Promise.all(runs.map(r => r.go('#/dashboard', 'push', { react: true, layout: true })));
    await wait(1100);
    check('fullscreen: the video page closing out of the document (the dashboard\'s layout): given back', on.calls.join() === 'on,off' && appliedCount(on.w, 'app-fullscreen') === 1 && !on.doc.getElementById('videoOsdPage'), on.calls.join());
    check('fullscreen check: ...told as the bug; Jellyfin giving it back there (a video still playing), a clean pass', checksOf(checked) === 'app-fullscreen:bug' && checksOf(playing) === 'app-fullscreen:clean' && playing.calls.join() === 'on,off', checksOf(checked) + ' / ' + checksOf(playing) + ' ' + playing.calls.join());
});
test('app-fullscreen', async check => {
    // A change of URL that keeps the video page: a dialog on it (dialogHelper pushes the same path, with its state,
    // and Back closes it), which viewManager doesn't see. And a change of page the router makes without viewManager
    // closing the video page: only viewManager's word counts now.
    const s = await shellSetup('f=&c=app-fullscreen');
    await s.openVideo();
    s.w.history.pushState({ dialogs: ['osd'] }, '', '#/video');
    await wait(30);
    s.w.history.back();
    await wait(30);
    s.w.history.pushState(null, '', '#/details?id=1');
    await wait(1100);
    check('fullscreen: a dialog on the video page, a URL change alone: left alone, nothing told', s.calls.join() === 'on' && !checks(s.posts).length && !appliedCount(s.w, 'app-fullscreen'), s.calls.join() + ' ' + checksOf(s));
});
test('app-fullscreen', async check => {
    // Two fixes waiting for the same global (window.NavigationHelper, set by the app after this script): both get it.
    const calls = [];
    const pm = buggyPm();
    const { w } = await setup(['stale-player', 'app-fullscreen'], {
        hash: '#/video',
        before: win => {
            win.Events = jellyfinEvents();
            win.NativeInterface = { disableFullscreen() {} }; win.NativeShell = { enableFullscreen() { calls.push('on'); }, disableFullscreen() { calls.push('off'); } };
        }
    });
    const helper = {};
    w.NavigationHelper = helper;
    helper.playbackManager = pm;
    await wait(20);
    pm.play({ ids: ['a'] });
    const view = w.document.createElement('div'); // the video page, as it asks
    view.id = 'videoOsdPage';
    w.document.body.appendChild(view);
    w.NativeShell.enableFullscreen();
    w.Events.trigger(pm, 'playerchange', [{ name: 'Chromecast', isLocalPlayer: false }]);
    await wait(1100);
    check('0.14 shared global: stale-player and app-fullscreen both hooked to the app\'s NavigationHelper', pm.plays.length === 1 && pm.swallowed === 0 && calls.join() === 'on,off', calls.join() + ' ' + pm.plays.length);
});
test('app-fullscreen', async check => {
    const runs = await Promise.all([shellSetup([]), shellSetup(['app-fullscreen'])]);
    const [off, on] = runs;
    await Promise.all([off.openVideo(), on.openVideo({ playing: true })]);
    await Promise.all([off.go('#/details?id=1', 'back'), on.go('#/details?id=1', 'back')]);
    await wait(1100);
    check('fullscreen: switched off: the app stays fullscreen', off.calls.join() === 'on');
    check('fullscreen: Jellyfin giving it back as the page closes (a video still playing): nothing more done', on.calls.join() === 'on,off' && !appliedCount(on.w, 'app-fullscreen'), on.calls.join());
});
test('app-fullscreen', async check => {
    const s = await shellSetup('f=&c=app-fullscreen');
    await s.openVideo();
    await s.go('#/home', 'push', { react: true });
    await wait(1100);
    check('fullscreen check: still fullscreen: "bug", and given back', checksOf(s) === 'app-fullscreen:bug' && s.calls.join() === 'on,off', checksOf(s));
});
test('app-fullscreen', async check => {
    const s = await shellSetup('f=&c=app-fullscreen');
    await s.openVideo();
    s.w.NativeShell.disableFullscreen();
    await s.go('#/home', 'push', { react: true });
    await wait(1100);
    check('fullscreen check: Jellyfin gave it back: nothing to tell (it was never left fullscreen)', checks(s.posts).length === 0 && s.calls.join() === 'on,off');
});
test('app-fullscreen', async check => {
    // Jellyfin's own release hangs on the same viewbeforehide (onViewHideStopPlayback), heard after the fix's.
    const runs = await Promise.all([shellSetup('f=&c=app-fullscreen'), shellSetup('f=&w=app-fullscreen')]);
    const [checked, watched] = runs;
    await Promise.all(runs.map(r => r.openVideo({ playing: true })));
    await Promise.all(runs.map(r => r.go('#/details?id=1', 'back')));
    await wait(1100);
    check('fullscreen check: Jellyfin gave it back as the page closed: a clean pass, nothing more done', checksOf(checked) === 'app-fullscreen:clean' && checked.calls.join() === 'on,off' && !appliedCount(checked.w, 'app-fullscreen'), checksOf(checked) + ' ' + checked.calls.join());
    check('fullscreen watch: ...nothing told, still watching', !checks(watched.posts).length && modeOf(watched.w, 'app-fullscreen') === 'watch' && watched.calls.join() === 'on,off', checksOf(watched) + ' ' + watched.calls.join());
});
test('app-fullscreen', async check => {
    const s = await shellSetup('f=&w=app-fullscreen');
    await s.openVideo();
    await s.go('#/home', 'push', { react: true });
    await wait(1100);
    check('fullscreen watch: still fullscreen: told, the fix is on again, and given back', checksOf(s) === 'app-fullscreen:bug' && modeOf(s.w, 'app-fullscreen') === 'fix' && s.calls.join() === 'on,off', checksOf(s));
});
test('app-fullscreen', async check => {
    // Two signs within a second (the page left while playback moves to a cast): one check, no false clean pass.
    const s = await shellSetup('f=&c=app-fullscreen');
    await s.openVideo();
    s.w.Events.trigger(s.pm, 'playerchange', [{ name: 'Chromecast', isLocalPlayer: false }]);
    await s.go('#/home', 'push', { react: true });
    await wait(1200);
    check('0.14 fullscreen check: two signs, one check: "bug" only, given back once', checksOf(s) === 'app-fullscreen:bug' && s.calls.join() === 'on,off', checksOf(s) + ' ' + s.calls.join());
});
test('app-fullscreen', async check => {
    // app-fullscreen: fullscreen asked for again within the second (another video opening) isn't Jellyfin giving it
    // back: no clean pass.
    const s = await shellSetup('f=&c=app-fullscreen');
    await s.openVideo();
    await s.go('#/details?id=1', 'link');
    await wait(300);
    await s.openVideo(); // another video's page asks again
    await wait(1000);
    check('bug hunt: app-fullscreen asked again within the second: no clean pass told', !checks(s.posts).includes('app-fullscreen:clean') && s.calls.join() === 'on,on', checksOf(s) + ' ' + s.calls.join());
});
