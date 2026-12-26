// ================================================================ video-landscape (jellyfin-web #8974)
'use strict';
const { appliedDetails, jellyfinEvents, setup, test, wait } = require('../shared');

// A phone's browser with Jellyfin's video player on the page. screen.orientation is Chrome's on Android: lock is
// refused outside fullscreen, and leaving fullscreen lets go. fullscreen(on): the player's fullscreen button; start():
// playbackManager announcing the player's item; size(w, h): the video's own size (0 until it has loaded).
// opts.layout, opts.before(window), opts.refuse (a computer's Chrome).
const phone = async (fixes, opts = {}) => {
    const events = jellyfinEvents(), player = { id: 'htmlvideoplayer', isLocalPlayer: true };
    const pm = { play() {}, getCurrentPlayer: () => player, getPlayerState: () => ({}) };
    const screenIs = { locked: '', locks: 0 };
    let full = null, dims = [1920, 800];
    const s = await setup(fixes, {
        hash: '#/video',
        before: w => {
            w.document.documentElement.classList.add(opts.layout || 'layout-mobile');
            Object.defineProperty(w.document, 'fullscreenElement', { configurable: true, get: () => full });
            w.screen.orientation = {
                lock(to) {
                    if (this !== w.screen.orientation) { throw new w.TypeError('Illegal invocation'); }
                    if (!full || opts.refuse) { return Promise.reject(new w.Error('SecurityError')); }
                    screenIs.locked = to;
                    screenIs.locks++;
                    return Promise.resolve();
                },
                unlock() { screenIs.locked = ''; }
            };
            w.Events = events;
            if (opts.before) { opts.before(w); }
        }
    });
    const video = s.doc.createElement('video');
    video.className = 'htmlvideoplayer';
    Object.defineProperty(video, 'videoWidth', { get: () => dims[0] });
    Object.defineProperty(video, 'videoHeight', { get: () => dims[1] });
    s.doc.body.appendChild(video);
    s.w.Events.on(pm, 'x', () => {}); // jellyfin-web subscribing: the script finds playbackManager
    const settled = () => wait(5).then(() => screenIs.locked);
    const start = () => { s.w.Events.trigger(pm, 'playbackstart', [player, {}]); return settled(); };
    const fullscreen = on => {
        full = on ? s.doc.documentElement : null;
        if (!on) { screenIs.locked = ''; }
        s.doc.dispatchEvent(new s.w.Event('fullscreenchange', { bubbles: true }));
        return settled();
    };
    return Object.assign(s, { player, screenIs, start, fullscreen, size: (w, h) => { dims = [w, h]; }, told: () => appliedDetails(s.w, 'video-landscape') });
};
test('video-landscape', async check => {
    const p = await phone(['video-landscape']);
    check('video-landscape: a video starting outside fullscreen is left alone (the browser would refuse)', await p.start() === '' && !p.told().length);
    check('video-landscape: fullscreen turns the screen to landscape', await p.fullscreen(true) === 'landscape' && p.told().join() === 'turned the screen to landscape for a video in fullscreen', p.told().join());
    check('video-landscape: leaving fullscreen asks for nothing', await p.fullscreen(false) === '' && p.screenIs.locks === 1);
    const off = await phone([]);
    await off.start();
    check('video-landscape: off: the screen stays as it is (the bug)', await off.fullscreen(true) === '');
});
test('video-landscape', async check => {
    const p = await phone(['video-landscape']);
    p.size(0, 0);
    check('video-landscape: fullscreen before the video has loaded waits for its start', await p.fullscreen(true) === '');
    p.size(1440, 1080);
    check('video-landscape: a video starting in fullscreen turns the screen', await p.start() === 'landscape');
    p.size(1080, 1920);
    check('video-landscape: a tall video next lets go of it', await p.start() === '' && p.screenIs.locks === 1);
    p.size(1080, 1080);
    check('video-landscape: a square one leaves the screen as it is', await p.start() === '' && p.screenIs.locks === 1);
    p.player.id = 'youtubeplayer';
    p.size(1920, 1080);
    check('video-landscape: another player\'s video is left alone', await p.start() === '' && p.screenIs.locks === 1);
});
test('video-landscape', async check => {
    for (const layout of ['layout-desktop', 'layout-tv']) {
        const other = await phone(['video-landscape'], { layout });
        check('video-landscape: ' + layout + ' is left alone', await other.fullscreen(true) === '');
    }
    const app = await phone(['video-landscape'], { before: w => { w.NativeInterface = {}; } });
    check('video-landscape: the Android app is left alone', await app.fullscreen(true) === '');
    const refused = await phone(['video-landscape'], { refuse: true });
    check('video-landscape: a refused lock counts for nothing and breaks nothing', await refused.fullscreen(true) === '' && !refused.told().length && !refused.w.__webClientFixes.failed.length);
    for (const without of [w => { delete w.screen.orientation; }, w => { delete w.screen.orientation.lock; }]) {
        const old = await phone(['video-landscape'], { before: without });
        await old.fullscreen(true);
        check('video-landscape: a browser with no lock is left alone', !old.w.__webClientFixes.failed.length, old.w.__webClientFixes.failed.join());
    }
});
