// ================================================================ kde-media-keys (jellyfin-web #5208, #5087)
'use strict';
const { appliedCount, checks, checksOf, logDetail, modeOf, setup, test, wait } = require('../shared');

// KDE's Plasma Browser Integration as its scripts work: its content script empties its list of the page's media
// session actions on a pagehide at window (content-script.js sendPlayerGone); its page script replaces
// navigator.mediaSession.setActionHandler with its own (an own property) and hands the content script that list
// whenever it changes, and defines metadata and playbackState as accessors (page-script.js). Both run as the page
// starts; opts.other: another plugin's hook (an own setActionHandler of its own) on top, as a plugin's script
// running after this one would add it; opts.late: the shim comes after this script
// (the extension reads its settings first), still before jellyfin-web sets its handlers. opts.shim false: a browser
// without the extension (its own media session; a window listener stands in for any other); opts.session false: no
// media session at all. jellyfin-web sets its eight handlers once, at start-up (mediaSessionSubscriber.ts), and on
// each change of view sends the view events and their page twins as CustomEvents with bubbles: true, the old view's
// hide events around the new one's show (viewManager.js); opts.fixed: a Jellyfin whose page events don't bubble.
// heard: what jellyfin-web's own pagehide listeners (one on the document, as pageClassOn adds, one on each view) got.
const MEDIA_ACTIONS = ['pause', 'play', 'previoustrack', 'nexttrack', 'stop', 'seekto', 'seekbackward', 'seekforward'];
const kdeSetup = async (fixes, opts = {}) => {
    const ext = { actions: [], gone: 0 };
    const shim = win => {
        const session = win.navigator.mediaSession, native = session.setActionHandler, handlers = {};
        session.setActionHandler = function (name, cb) {
            const before = Object.keys(handlers).sort().join();
            if (cb) { handlers[name] = cb; } else { delete handlers[name]; }
            if (Object.keys(handlers).sort().join() !== before) { ext.actions = Object.keys(handlers); }
            return native.call(session, name, cb);
        };
        const kept = { metadata: null, playbackState: 'none' };
        ['metadata', 'playbackState'].forEach(k => Object.defineProperty(session, k, { get: () => kept[k], set: v => { kept[k] = v; } }));
    };
    const otherHook = win => { // another plugin wrapping setActionHandler (an own property)
        const ms = win.navigator.mediaSession, original = ms.setActionHandler.bind(ms);
        ms.setActionHandler = (action, handler) => original(action, handler);
    };
    const s = await setup(fixes, {
        before: win => {
            if (opts.app) { win.NativeInterface = {}; }
            if (opts.session !== false) {
                class MediaSession { setActionHandler() {} }
                win.navigator.mediaSession = new MediaSession();
            }
            win.addEventListener('pagehide', () => { ext.gone++; ext.actions = []; });
            if (opts.shim !== false && opts.session !== false && !opts.late) { shim(win); }
        }
    });
    const { w, doc } = s;
    if (opts.late) { shim(w); }
    if (opts.other) { otherHook(w); }
    if (opts.session !== false) { MEDIA_ACTIONS.forEach(a => w.navigator.mediaSession.setActionHandler(a, () => {})); }
    const heard = { doc: 0, view: 0 };
    doc.addEventListener('pagehide', e => { if (e.target.classList && e.target.classList.contains('page')) { heard.doc++; } });
    const send = (view, name) => {
        const info = { detail: { type: null, properties: [] }, bubbles: !opts.fixed, cancelable: false };
        view.dispatchEvent(new w.CustomEvent(name, info));
        view.dispatchEvent(new w.CustomEvent(name.replace('view', 'page'), info));
    };
    let current = null;
    const change = () => {
        const view = doc.createElement('div');
        view.className = 'page';
        view.setAttribute('data-role', 'page');
        view.addEventListener('pagehide', () => { heard.view++; });
        doc.body.appendChild(view);
        if (current) { send(current, 'viewbeforehide'); }
        send(view, 'viewbeforeshow');
        if (current) { send(current, 'viewhide'); }
        send(view, 'viewshow');
        current = view;
    };
    change(); // the page Jellyfin opens on: nothing hidden
    const keeps = () => ext.actions.includes('nexttrack') && ext.actions.includes('previoustrack');
    return Object.assign(s, { ext, heard, change, keeps, count: () => appliedCount(w, 'kde-media-keys') });
};
test('kde-media-keys', async check => {
    const k = await kdeSetup(['kde-media-keys']);
    check('kde-media-keys: the extension has Jellyfin\'s actions from the start', k.ext.actions.length === 8 && k.keeps(), k.ext.actions.join());
    k.change();
    k.change();
    await wait(10);
    check('kde-media-keys: page changes: Next and Previous kept, the player not gone', k.keeps() && k.ext.gone === 0, JSON.stringify(k.ext));
    check('kde-media-keys: ...counted each time', k.count() === 2 && logDetail(k.w, 0) === 'kept a page change\'s pagehide from the window, so the Plasma Browser Integration keeps Next and Previous', JSON.stringify(k.w.__webClientFixes.log));
    check('kde-media-keys: Jellyfin\'s own listeners (the document\'s and the views\') still hear its pagehide', k.heard.doc === 2 && k.heard.view === 2, JSON.stringify(k.heard));
    k.w.dispatchEvent(new k.w.PageTransitionEvent('pagehide', { persisted: false }));
    check('kde-media-keys: the browser\'s real pagehide (on window) still reaches the extension, and isn\'t counted', k.ext.gone === 1 && k.count() === 2);
});
test('kde-media-keys', async check => {
    const k = await kdeSetup(['kde-media-keys']);
    const view = k.doc.querySelector('.page');
    view.dispatchEvent(new k.w.Event('pagehide', { bubbles: true }));
    k.doc.dispatchEvent(new k.w.CustomEvent('pagehide', { bubbles: true }));
    view.dispatchEvent(new k.w.CustomEvent('pagebeforehide', { bubbles: true }));
    check('kde-media-keys: a pagehide that isn\'t jellyfin-web\'s page change (a plain Event, one sent on the document), and pagebeforehide: left alone', k.ext.gone === 2 && k.count() === 0, JSON.stringify(k.ext));
});
test('kde-media-keys', async check => {
    const k = await kdeSetup(['kde-media-keys'], { late: true });
    k.change();
    check('kde-media-keys: the shim coming after this script (before Jellyfin\'s handlers): kept all the same', k.keeps() && k.ext.gone === 0 && k.count() === 1, JSON.stringify(k.ext));
});
test('kde-media-keys', async check => {
    const k = await kdeSetup(['kde-media-keys'], { shim: false });
    k.change();
    check('kde-media-keys: no extension (the browser\'s own media session): the page change goes on to window, as Jellyfin sends it', k.ext.gone === 1 && k.count() === 0 && k.heard.doc === 1);
    k.w.close();
    const none = await kdeSetup(['kde-media-keys'], { session: false });
    none.change();
    check('kde-media-keys: no media session at all: the same', none.ext.gone === 1 && none.count() === 0);
    none.w.close();
    const app = await kdeSetup(['kde-media-keys'], { app: true });
    app.change();
    check('kde-media-keys: the Android app (no browser extensions): nothing installed', app.ext.gone === 1 && app.count() === 0);
});
test('kde-media-keys', async check => {
    // Another plugin may wrap setActionHandler too (an own property, as the extension's shim is): 0.16.0.0 took that
    // for the extension, stopping each page change's pagehide and counting it.
    const [alone, both] = [await kdeSetup(['kde-media-keys'], { shim: false, other: true }), await kdeSetup(['kde-media-keys'], { other: true })];
    alone.change(); both.change();
    check('0.16.1 kde-media-keys: another plugin\'s hook without the extension: the page change goes on to window, nothing counted', alone.ext.gone === 1 && alone.count() === 0 && alone.heard.doc === 1, JSON.stringify(alone.ext) + ' ' + alone.count());
    check('0.16.1 kde-media-keys: another plugin\'s hook over the extension\'s shim: still kept', both.ext.gone === 0 && both.count() === 1 && both.keeps(), JSON.stringify(both.ext) + ' ' + both.count());
    alone.w.close(); both.w.close();
});
test('kde-media-keys', async check => {
    const k = await kdeSetup([]);
    k.change();
    check('kde-media-keys: off: a page change empties the extension\'s actions (the bug)', !k.keeps() && k.ext.actions.length === 0 && k.ext.gone === 1 && k.count() === 0);
});
test('kde-media-keys', async check => {
    const k = await kdeSetup('f=&c=kde-media-keys');
    k.change();
    k.change();
    await wait(10);
    check('kde-media-keys check: the page change\'s pagehide on its way to window is the bug (once a page), and repaired', checksOf(k) === 'kde-media-keys:bug' && k.keeps() && k.ext.gone === 0 && k.count() === 2, checksOf(k));
});
test('kde-media-keys', async check => {
    const k = await kdeSetup('f=&c=kde-media-keys', { fixed: true });
    k.change();
    k.change();
    await wait(10);
    check('kde-media-keys check: a page change sending no pagehide on to window is a clean pass (once an hour)', checksOf(k) === 'kde-media-keys:clean' && k.keeps() && k.count() === 0, checksOf(k));
});
test('kde-media-keys', async check => {
    const k = await kdeSetup('f=&c=kde-media-keys', { shim: false });
    k.change();
    await wait(10);
    const fixed = await kdeSetup('f=&c=kde-media-keys', { shim: false, fixed: true });
    fixed.change();
    await wait(10);
    check('kde-media-keys check: without the extension a page change tells nothing either way', checks(k.posts).length === 0 && checks(fixed.posts).length === 0 && k.ext.gone === 1, checksOf(k));
});
test('kde-media-keys', async check => {
    const k = await kdeSetup('f=&w=kde-media-keys');
    k.change();
    check('kde-media-keys watch: the bug reported and the fix back on, before the extension heard that pagehide', checksOf(k) === 'kde-media-keys:bug' && modeOf(k.w, 'kde-media-keys') === 'fix' && k.keeps() && k.ext.gone === 0 && k.count() === 1, checksOf(k) + ' ' + JSON.stringify(k.ext));
    k.change();
    check('kde-media-keys watch: ...and kept from then on', k.keeps() && k.count() === 2 && checks(k.posts).length === 1);
    k.w.close();
    const fixed = await kdeSetup('f=&w=kde-media-keys', { fixed: true });
    fixed.change();
    await wait(10);
    check('kde-media-keys watch: a Jellyfin whose page events stay in the page: nothing reported or done', checks(fixed.posts).length === 0 && modeOf(fixed.w, 'kde-media-keys') === 'watch' && fixed.count() === 0);
});
