// ================================================================ app-autoplay (jellyfin-android #2259)
'use strict';
const { addMedia, appliedCount, checks, checksOf, logDetail, modeOf, setup, test, wait } = require('../shared');

// The app's web view: an element's play() needs a tap from the last few seconds (navigator.userActivation.isActive)
// until it has played once; else it is refused with NotAllowedError, which jellyfin-web swallows (playWithPromise).
const autoplay = async (fixes, opts = {}) => {
    const ua = { isActive: false };
    let stub = null;
    const s = await setup(fixes, {
        before: win => {
            if (opts.app !== false) { win.NativeInterface = {}; }
            Object.defineProperty(win.navigator, 'userActivation', { get: () => ua, configurable: true });
            stub = win.HTMLMediaElement.prototype.play = function () {
                if (opts.allow || ua.isActive || this.__unlocked) {
                    this.__unlocked = true;
                    this.__paused = false;
                    return Promise.resolve();
                }
                return Promise.reject(new win.DOMException('play() can only be initiated by a user gesture.', 'NotAllowedError'));
            };
        }
    });
    const media = (kind, cls) => {
        const el = addMedia(s.w, kind, { paused: true });
        if (cls) { el.className = cls; }
        return el;
    };
    const video = media('video', 'htmlvideoplayer');
    const start = async el => { el.play().catch(() => {}); await wait(10); };
    const tap = async target => {
        ua.isActive = true;
        target.dispatchEvent(new s.w.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        await wait(20);
        ua.isActive = false;
    };
    const key = async k => {
        ua.isActive = true;
        s.doc.body.dispatchEvent(new s.w.KeyboardEvent('keydown', { key: k, bubbles: true }));
        await wait(20);
        ua.isActive = false;
    };
    const count = () => appliedCount(s.w, 'app-autoplay');
    return Object.assign(s, { ua, stub, media, video, start, tap, key, count });
};
test('app-autoplay', async check => {
    const a = await autoplay(['app-autoplay']);
    await a.start(a.video);
    check('0.15 app-autoplay: the refused start stays paused until a tap', a.video.paused && a.count() === 0);
    await a.tap(a.doc.body);
    check('0.15 app-autoplay: the next tap starts it', !a.video.paused && a.count() === 1 && logDetail(a.w, 0) === 'started a video the app held back until a tap', JSON.stringify(a.w.__webClientFixes.log));
    a.video.__paused = true; // paused by the user since
    await a.tap(a.doc.body);
    check('0.15 app-autoplay: once: a later tap is Jellyfin\'s', a.video.paused && a.count() === 1);
});
test('app-autoplay', async check => {
    const a = await autoplay(['app-autoplay']);
    const button = a.doc.createElement('button');
    a.doc.body.appendChild(button);
    await a.start(a.video);
    await a.tap(button);
    check('0.15 app-autoplay: a tap on a button is left to it, still waiting', a.video.paused && a.count() === 0);
    await a.key('Escape');
    await a.key('GoBack');
    check('0.15 app-autoplay: keys that go back are left alone too', a.video.paused && a.count() === 0);
    await a.key('Enter');
    check('0.15 app-autoplay: another key press starts it', !a.video.paused && a.count() === 1);
});
test('app-autoplay', async check => {
    const a = await autoplay(['app-autoplay']);
    await a.start(a.video);
    a.doc.body.addEventListener('click', () => { a.video.play(); }); // Jellyfin's own handler starts it on the tap
    await a.tap(a.doc.body);
    check('0.15 app-autoplay: started by Jellyfin\'s own handler for the tap: not started again or counted', !a.video.paused && a.count() === 0);
});
test('app-autoplay', async check => {
    const a = await autoplay(['app-autoplay']);
    const other = a.media('video'); // a trailer's or another plugin's element
    await a.start(other);
    await a.tap(a.doc.body);
    check('0.15 app-autoplay: another element than Jellyfin\'s players: left alone', other.paused && a.count() === 0);
    const audio = a.media('audio', 'mediaPlayerAudio');
    await a.start(audio);
    await a.tap(a.doc.body);
    check('0.15 app-autoplay: Jellyfin\'s audio element is started by a tap too', !audio.paused && a.count() === 1 && /started audio/.test(logDetail(a.w, 0)));
});
test('app-autoplay', async check => {
    const off = await autoplay([]);
    await off.start(off.video);
    await off.tap(off.doc.body);
    check('0.15 app-autoplay: off: play() left alone', off.w.HTMLMediaElement.prototype.play === off.stub && off.video.paused);
});
test('app-autoplay', async check => {
    const browser = await autoplay(['app-autoplay'], { app: false });
    check('0.15 app-autoplay: not the Android app: play() left alone', browser.w.HTMLMediaElement.prototype.play === browser.stub);
});
test('app-autoplay', async check => {
    const a = await autoplay('f=&c=app-autoplay');
    await a.start(a.video);
    check('0.15 app-autoplay check: a start without a tap refused is the bug', checksOf(a) === 'app-autoplay:bug', checksOf(a));
    await a.tap(a.doc.body);
    check('0.15 app-autoplay check: ...and repaired', !a.video.paused && a.count() === 1);
});
test('app-autoplay', async check => {
    const a = await autoplay('f=&c=app-autoplay', { allow: true });
    await a.start(a.video);
    check('0.15 app-autoplay check: a start without a tap that plays is a clean pass', checksOf(a) === 'app-autoplay:clean', checksOf(a));
});
test('app-autoplay', async check => {
    const a = await autoplay('f=&c=app-autoplay');
    a.ua.isActive = true;
    await a.start(a.video);
    a.ua.isActive = false;
    a.video.__paused = true;
    await a.start(a.video); // played once: the web view lets it play now
    check('0.15 app-autoplay check: a start right after a tap, or of an element that has played, tells nothing', checks(a.posts).length === 0, checksOf(a));
});
test('app-autoplay', async check => {
    const a = await autoplay('f=&w=app-autoplay');
    check('0.15 app-autoplay watch: play() hooked to look', a.w.HTMLMediaElement.prototype.play !== a.stub);
    await a.start(a.video);
    check('0.15 app-autoplay watch: a refusal is reported and brings the fix back', checksOf(a) === 'app-autoplay:bug' && modeOf(a.w, 'app-autoplay') === 'fix');
    await a.tap(a.doc.body);
    check('0.15 app-autoplay watch: ...so the next tap starts it', !a.video.paused && a.count() === 1);
});
test('app-autoplay', async check => {
    const ok = await autoplay('f=&w=app-autoplay', { allow: true });
    await ok.start(ok.video);
    check('0.15 app-autoplay watch: a start that plays sends nothing', ok.posts.length === 0);
});
test('app-autoplay', async check => {
    // The fix's step after play() failing (here the app's userActivation unreadable): play() answers as the element
    // did, nothing thrown, the failure listed under the method it steps into, not a bare 'play'.
    const a = await autoplay(['app-autoplay']);
    Object.defineProperty(a.w.navigator, 'userActivation', { get: () => { throw new Error('no activation'); }, configurable: true });
    let threw = null, answer = null;
    try { answer = a.video.play(); } catch (e) { threw = e; }
    const outcome = answer && typeof answer.then === 'function' ? await answer.then(() => 'played', e => e.name) : String(answer);
    const failed = a.w.__webClientFixes.failed;
    check('app-autoplay: the fix failing after play(): the element\'s own answer (refused), nothing thrown, listed as HTMLMediaElement.play\'s', !threw && outcome === 'NotAllowedError' && failed.includes('could not hook HTMLMediaElement.play: no activation'), threw + ' ' + outcome + ' ' + failed.join(' | '));
});
